import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createJsonFileCitizenSessionStore,
  type CitizenAssignment,
  type CitizenSessionStore,
} from "@civ/cognition/routing";
import {
  claudeWire,
  DEFAULT_1V1_ASSIGNMENTS,
  emit,
  install,
  makeHarness,
  openaiWire,
  ready,
  sleep,
  until,
  withTimeout,
} from "./support.js";

install();

const FOUR_CITIZEN_ASSIGNMENTS: readonly CitizenAssignment[] = [
  {
    citizenId: "gpt-1",
    citizenName: "GPT_1",
    family: "gpt",
    model: "gpt-4o-mini",
    credential: { env: "KEY_GPT_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
  {
    citizenId: "gpt-2",
    citizenName: "GPT_2",
    family: "gpt",
    model: "gpt-4o-mini",
    credential: { env: "KEY_GPT_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
  {
    citizenId: "claude-1",
    citizenName: "Claude_1",
    family: "claude",
    model: "claude-haiku-5-5",
    credential: { env: "KEY_CLAUDE_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
  {
    citizenId: "claude-2",
    citizenName: "Claude_2",
    family: "claude",
    model: "claude-haiku-5-5",
    credential: { env: "KEY_CLAUDE_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
];

describe("Provider Safety Hardening & Edge-Case Regressions", () => {
  describe("1. Multi-Citizen Concurrency & Boundary Enforcement", () => {
    it("concurrency ceiling of 2 strictly blocks surplus concurrent citizens without leaking spend or request counts", async () => {
      const h = await ready({
        assignments: FOUR_CITIZEN_ASSIGNMENTS,
        maxConcurrency: 2,
        maxRequestsPerRun: 10,
        spendAllowanceUsd: 1.0,
      });

      let releaseGate!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      // Both transports wait on the barrier
      h.openaiTransport.setResponder(async () => {
        await barrier;
        return { rawBody: openaiWire() };
      });
      h.claudeTransport.setResponder(async () => {
        await barrier;
        return { rawBody: claudeWire() };
      });

      // Launch decisions for citizens 1 and 2 (they should occupy concurrency slots 1 and 2)
      await h.tickCitizenOnly("gpt-1");
      await h.tickCitizenOnly("claude-1");
      await until(() => h.registry.accounting().experiment.inFlight === 2, 3000, "two in flight");

      // Attempt to launch citizen 3 while concurrency ceiling (2) is reached
      await h.tickCitizenOnly("gpt-2");
      // Give tick cycle a moment to process the refusal
      await sleep(50);

      // Concurrency was not breached
      expect(h.registry.accounting().experiment.inFlight).toBe(2);

      // Release barrier so first two finish
      releaseGate();
      await until(() => h.registry.accounting().experiment.inFlight === 0, 3000, "all completed");

      const acc = h.registry.accounting();
      // Only the two admitted citizens were charged
      expect(acc.experiment.requestsUsed).toBe(2);
      expect(acc.citizens["gpt-2"]?.requests ?? 0).toBe(0);
      expect(acc.citizens["gpt-2"]?.estimatedSpendUsd ?? 0).toBe(0);
    });
  });

  describe("2. Concurrent Emergency Stop & In-Flight Abort", () => {
    it("gate.revoke() aborts multiple concurrent in-flight requests across both GPT and Claude immediately", async () => {
      const h = await ready({
        assignments: withTimeout(30_000),
        maxConcurrency: 2,
      });

      let gptStarted = false;
      let claudeStarted = false;

      h.openaiTransport.setResponder(async (_req, signal) => {
        gptStarted = true;
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted by signal")), { once: true });
        });
        return { rawBody: openaiWire() };
      });

      h.claudeTransport.setResponder(async (_req, signal) => {
        claudeStarted = true;
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted by signal")), { once: true });
        });
        return { rawBody: claudeWire() };
      });

      await h.tickCitizenOnly("gpt-a");
      await h.tickCitizenOnly("claude-a");
      await until(() => gptStarted && claudeStarted, 3000, "both started");

      // Trigger emergency stop while both requests are suspended waiting for response
      h.gate.revoke("operator-emergency-kill");
      expect(h.gate.snapshot.revokedFor).toBe("operator-emergency-kill");

      // Wait for manager runtimes to settle
      await until(() => h.registry.accounting().experiment.inFlight === 0, 3000, "in-flight cleared");

      // Further attempts must be denied immediately at the gate
      const refusalGpt = h.gate.take();
      expect(refusalGpt).toMatch(/operator-emergency-kill/);
      expect(h.gate.snapshot.denied).toBeGreaterThanOrEqual(1);
    });

    it("gate.revoke() halts pending retries during backoff delay before second wire request", async () => {
      const h = await ready({
        maxRequestsPerRun: 10,
        assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 2, timeoutMs: 10_000 })),
      });

      let gptAttempts = 0;
      h.openaiTransport.setResponder(async () => {
        gptAttempts += 1;
        // First attempt fails with 503 retryable error
        const err = new Error("503 Service Unavailable") as Error & { httpStatus: number; retryAfterMs: number };
        err.httpStatus = 503;
        err.retryAfterMs = 500; // 500ms retry-after
        throw err;
      });

      await h.tickCitizenOnly("gpt-a");
      await until(() => gptAttempts === 1, 2000, "first attempt made");

      // Revoke the gate while GPT is in the 500ms retry backoff sleep
      h.gate.revoke("emergency-revoke-during-retry");

      // Wait beyond the retry wait time
      await sleep(700);

      // The second attempt was never sent because gate was revoked
      expect(gptAttempts).toBe(1);
      expect(h.gate.snapshot.revokedFor).toBe("emergency-revoke-during-retry");
    });
  });

  describe("3. Durable Request Ceilings Across Multiple Restarts", () => {
    it("rotating runId across 3 successive restarts preserves cumulative request count and enforces ceiling", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "civ-hardening-store-"));
      const filePath = join(tmp, "sessions.json");
      const store = createJsonFileCitizenSessionStore(filePath);

      try {
        // Run 1: maxRequestsPerRun = 3, execute 2 requests
        {
          const h1 = await ready({
            runId: "run-cycle-1",
            sessionStore: store,
            maxRequestsPerRun: 3,
            spendAllowanceUsd: 1.0,
          });
          h1.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
          h1.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));

          await h1.tickBoth();
          expect(h1.registry.accounting().experiment.requestsUsed).toBe(2);
          await h1.stop();
        }

        // Run 2: new runId, execute 1 request (bringing total to 3 = limit)
        {
          const h2 = await ready({
            runId: "run-cycle-2",
            sessionStore: store,
            maxRequestsPerRun: 3,
            spendAllowanceUsd: 1.0,
          });
          expect(h2.registry.accounting().experiment.requestsUsed).toBe(2);

          h2.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
          await h2.tickCitizen("gpt-a");
          expect(h2.registry.accounting().experiment.requestsUsed).toBe(3);
          await h2.stop();
        }

        // Run 3: third runId, attempt another request -> must be rejected by ceiling
        {
          const h3 = await ready({
            runId: "run-cycle-3",
            sessionStore: store,
            maxRequestsPerRun: 3,
            spendAllowanceUsd: 1.0,
          });
          expect(h3.registry.accounting().experiment.requestsUsed).toBe(3);

          let attempted = false;
          h3.claudeTransport.setResponder(() => {
            attempted = true;
            return { rawBody: claudeWire() };
          });

          await h3.tickCitizen("claude-a");

          // Request was refused before network dispatch; requestsUsed did not exceed 3
          expect(attempted).toBe(false);
          expect(h3.registry.accounting().experiment.requestsUsed).toBe(3);
          await h3.stop();
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("4. Unknown-Usage Holds & Fail-Closed Safety", () => {
    it("invalid negative token counts in wire response trigger an unknown-usage hold and close the gate fail-closed", async () => {
      const h = await ready({
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1.0,
      });

      h.openaiTransport.setResponder(() => ({
        rawBody: openaiWire({
          usage: { input_tokens: -100, output_tokens: 50 },
        }),
      }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => h.registry.accounting().experiment.closedReason !== undefined, 3000, "gate closed");

      const acc = h.registry.accounting();
      expect(acc.experiment.closedReason).toMatch(/invalid token usage/);
      // The reservation was held, not zeroed
      expect(acc.experiment.heldUsd).toBeGreaterThan(0);

      // Subsequent decisions cannot be admitted
      let secondAttemptSent = false;
      h.claudeTransport.setResponder(() => {
        secondAttemptSent = true;
        return { rawBody: claudeWire() };
      });
      await h.tickCitizenOnly("claude-a");
      await sleep(50);
      expect(secondAttemptSent).toBe(false);
    });

    it("completely missing usage object in wire response triggers an unknown-usage hold", async () => {
      const h = await ready({
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1.0,
      });

      h.openaiTransport.setResponder(() => ({
        rawBody: openaiWire({
          usage: null, // explicitly strip usage object
        }),
      }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => h.registry.accounting().experiment.closedReason !== undefined, 3000, "gate closed");

      const acc = h.registry.accounting();
      expect(acc.experiment.closedReason).toMatch(/missing token usage/);
      expect(acc.experiment.heldUsd).toBeGreaterThan(0);
    });
  });

  describe("5. Model Mismatches & Alias Swapping Defense", () => {
    it("response claiming to be a different unassigned model triggers an unknown-usage hold", async () => {
      const h = await ready({
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1.0,
      });

      // Assigned gpt-4o-mini, but wire response reports gpt-4o
      h.openaiTransport.setResponder(() => ({
        rawBody: openaiWire({
          model: "gpt-4o",
        }),
      }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => h.registry.accounting().experiment.closedReason !== undefined, 3000, "gate closed");

      const acc = h.registry.accounting();
      expect(acc.experiment.closedReason).toMatch(/served by a different model than requested: 'gpt-4o'/);
      expect(acc.experiment.heldUsd).toBeGreaterThan(0);
    });

    it("Claude response reporting mismatched model is rejected by the transport", async () => {
      const h = await ready({
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1.0,
      });

      // Assigned claude-haiku-5-5, but wire returns claude-opus-5-5
      h.claudeTransport.setResponder(() => ({
        rawBody: claudeWire({
          model: "claude-opus-5-5",
        }),
      }));

      await h.tickCitizenOnly("claude-a");
      // The decision fails and fallback is engaged (or LLMSkipped)
      await until(() => {
        const evs = h.registry.evidenceLog();
        return evs.some((e) => e.citizenId === "claude-a");
      });

      const evs = h.registry.evidenceLog().filter((e) => e.citizenId === "claude-a");
      expect(evs.some((e) => e.failure?.includes("claude-opus-5-5") || e.outcome === "failed" || e.outcome === "fallback")).toBe(true);
    });
  });

  describe("6. Malformed Payloads & Secret Leak Protection", () => {
    it("secret leak in OpenAI wire response is detected by assertNoSecretLeak and blocked", async () => {
      const h = await ready();

      // Malicious or misconfigured mock returning the API key in the response body
      h.openaiTransport.setResponder((req) => ({
        rawBody: openaiWire({
          text: JSON.stringify({
            goal: "explore",
            reason: `leaked: ${req.apiKey}`,
          }),
        }),
      }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => {
        const evs = h.registry.evidenceLog();
        return evs.some((e) => e.citizenId === "gpt-a" && e.outcome === "failed");
      });

      const failedEv = h.registry.evidenceLog().find((e) => e.citizenId === "gpt-a" && e.outcome === "failed");
      expect(failedEv?.failure).toMatch(/echoes the API key/i);
    });

    it("malformed response with no output content fails cleanly without throwing unhandled exceptions", async () => {
      const h = await ready();

      h.openaiTransport.setResponder(() => ({
        rawBody: JSON.stringify({
          id: "resp_empty",
          object: "response",
          status: "completed",
          model: "gpt-4o-mini-2024-07-18",
          output: [], // Empty output
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => {
        const evs = h.registry.evidenceLog();
        return evs.some((e) => e.citizenId === "gpt-a");
      });

      const ev = h.registry.evidenceLog().find((e) => e.citizenId === "gpt-a");
      expect(ev?.outcome).toBe("failed");
      expect(ev?.failure).toMatch(/no decision text/i);
    });
  });

  describe("7. Failed Budget Persistence Fail-Closed Behavior", () => {
    it("throwing session store immediately closes the budget gate to prevent unrecorded spend", async () => {
      const faultyStore: CitizenSessionStore = {
        load: () => undefined,
        save: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      };

      const h = await ready({
        sessionStore: faultyStore,
        maxRequestsPerRun: 10,
        spendAllowanceUsd: 1.0,
      });

      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));

      await h.tickCitizenOnly("gpt-a");
      await until(() => h.registry.accounting().experiment.closedReason !== undefined, 3000, "gate closed");

      const acc = h.registry.accounting();
      expect(acc.experiment.closedReason).toMatch(/session accounting could not be persisted/);

      // Any further request from another citizen is blocked
      let secondAttemptRan = false;
      h.claudeTransport.setResponder(() => {
        secondAttemptRan = true;
        return { rawBody: claudeWire() };
      });
      await h.tickCitizenOnly("claude-a");
      await sleep(50);
      expect(secondAttemptRan).toBe(false);
    });
  });
});
