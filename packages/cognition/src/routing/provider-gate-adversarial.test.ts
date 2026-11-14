import { createDurableTestSessionStore } from "../testing/durable-session-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudBudgetGate } from "../cloud-budget.js";
import { CloudDecisionLedger } from "../decision-record.js";
import type { CognitionPrompt } from "../schema.js";
import { ClaudeMessagesProvider } from "./claude-messages.js";
import { createClaudeSdkTransport } from "./claude-sdk-transport.js";
import {
  OFFLINE_2V2_ASSIGNMENTS,
  offlineRegistry as scriptedRegistry,
} from "./offline-fixture.js";
import {
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  type PaidRequestApproval,
} from "./paid-request-gate.js";

/**
 * Adversarial Provider Safety Test Suite.
 *
 * Verifies provider-side gate contract, fail-closed boundaries, durable budget holds,
 * and accounting integrity across simulated adversarial scenarios for GPT and Claude citizens:
 *
 * 1. Revoke before first request
 * 2. Revoke after HTTP 503 but before retry
 * 3. Revoke during in-flight request
 * 4. Missing gate or wrong run ID
 * 5. Wrong citizen/provider key format
 * 6. Unknown usage after cancellation / missing usage
 * 7. Restart after partial budget reservation
 * 8. 4 concurrent citizens sharing capped owner approval
 */

// Paid-path fixtures explicitly provision durable storage; the public fixture never fills in a missing store.
const offlineRegistry = (options: Parameters<typeof scriptedRegistry>[0] = {}) => scriptedRegistry({
  ...options, store: options.store ?? createDurableTestSessionStore(),
});

const RUN = "adversarial-gate-run";
const NAME = {
  "gpt-a": "GPT-A",
  "claude-a": "Claude-A",
  "gpt-b": "GPT-B",
  "claude-b": "Claude-B",
} as const;

const prompt = (name: string): CognitionPrompt => ({
  citizenName: name,
  health: 20,
  hunger: 14,
  inventory: [],
  settlementNeeds: [],
  memories: ["adversarial-test-memory"],
  nearbyCitizens: [],
});

const networkGuard = vi.fn(() => {
  throw new Error("Adversarial test error: real network unexpectedly reached");
});

beforeEach(() => {
  vi.stubGlobal("fetch", networkGuard);
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(networkGuard).not.toHaveBeenCalled();
});

function validApproval(over: Partial<PaidRequestApproval> = {}): PaidRequestApproval {
  return {
    ownerApprovalReference: "owner-ref-adversarial-1",
    runId: RUN,
    maxRequests: 20,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...over,
  };
}

function makeApprovedGate(over: Partial<PaidRequestApproval> = {}, envVal = RUN): PaidRequestGate {
  return PaidRequestGate.fromApproval(validApproval(over), {
    env: { [PAID_RUN_APPROVAL_ENV]: envVal },
  });
}

describe("Adversarial Provider Safety: Gate Contract & Boundaries", () => {
  describe("1. Revoke before first request", () => {
    it.each(["gpt-a", "claude-a"] as const)(
      "%s: revocation before first request refuses immediately with zero network dispatch and zero hold",
      async (id) => {
        const gate = makeApprovedGate({ maxRequests: 5 });
        const { registry, openai, claude } = offlineRegistry({
          runId: RUN,
          gate,
          allowPaidRequests: true,
        });

        gate.revoke("owner-emergency-stop-before-first-request");

        await expect(registry.providerFor(id).decide(prompt(NAME[id]))).rejects.toThrow(
          /revok|owner-emergency-stop-before-first-request/,
        );

        // Verification: 0 calls reached fake transport/fetch
        expect(openai.calls).toHaveLength(0);
        expect(claude.get("claude-a")?.calls).toHaveLength(0);

        // Verification: 0 spend and 0 hold recorded against budget
        const accounting = registry.accounting();
        expect(accounting.experiment).toMatchObject({
          spendUsd: 0,
          heldUsd: 0,
          reservedUsd: 0,
          inFlight: 0,
        });
      },
    );
  });

  describe("2. Revoke after HTTP 503 but before retry", () => {
    const patientAssignments = OFFLINE_2V2_ASSIGNMENTS.map((a) => ({
      ...a,
      timeoutMs: 30_000,
      maxRetries: 2,
    }));

    it.each(["gpt-a", "claude-a"] as const)(
      "%s: revoking during retry backoff cancels retry before send and preserves attempt-1 durable hold",
      async (id) => {
        let attemptsMade = 0;
        const gate = makeApprovedGate({ maxRequests: 10 });
        const { registry } = offlineRegistry({
          runId: RUN,
          gate,
          allowPaidRequests: true,
          assignments: patientAssignments,
          retryBaseDelayMs: 2_000, // delay long enough to revoke during wait
          script: () => {
            attemptsMade += 1;
            return { status: 503, retryAfterMs: 2_000 };
          },
        });

        const session = registry.providerFor(id);
        const pending = session.decide(prompt(NAME[id]));
        pending.catch(() => undefined);

        // Wait until first attempt has failed with 503 and is in backoff delay
        await vi.waitFor(() => expect(attemptsMade).toBe(1));

        // Revoke the gate during backoff delay
        gate.revoke("revoked-during-503-backoff");

        await expect(pending).rejects.toThrow();

        // Ensure retry was NOT sent (attempt count remains exactly 1)
        expect(attemptsMade).toBe(1);

        const accounting = registry.accounting();
        // Attempt 1 was sent over the wire, so its attempt cost bound remains held in heldUsd
        expect(accounting.experiment.heldUsd).toBeGreaterThan(0);
        expect(accounting.experiment.inFlight).toBe(0);
        expect(accounting.experiment.reservedUsd).toBe(0);
        // Only 1 attempt counted, 0 retries charged
        expect(accounting.citizens[id]!.requests).toBe(1);
        expect(accounting.citizens[id]!.retries).toBe(0);
      },
    );
  });

  describe("3. Revoke during in-flight request", () => {
    it.each(["gpt-a", "claude-a"] as const)(
      "%s: revoking while request is in flight aborts via gate.signal and records unverified hold",
      async (id) => {
        let receivedCall = false;
        const gate = makeApprovedGate({ maxRequests: 5 });
        const { registry } = offlineRegistry({
          runId: RUN,
          gate,
          allowPaidRequests: true,
          script: () => {
            receivedCall = true;
            return { hang: true }; // hangs until aborted by signal
          },
        });

        const session = registry.providerFor(id);
        const pending = session.decide(prompt(NAME[id]));
        pending.catch(() => undefined);

        await vi.waitFor(() => expect(receivedCall).toBe(true));

        // Revoke while in-flight
        gate.revoke("stop-while-in-flight");

        await expect(pending).rejects.toThrow();

        const accounting = registry.accounting();
        // Since request bytes left the client before revocation, unverified hold is retained
        expect(accounting.experiment.heldUsd).toBeGreaterThan(0);
        expect(accounting.experiment.inFlight).toBe(0);
        expect(accounting.citizens[id]!.unverifiedHoldUsd).toBeGreaterThan(0);
      },
    );
  });

  describe("4. Missing gate or wrong run ID", () => {
    it("OpenAI live provider throws if required PaidRequestGate is absent", async () => {
      const budget = new CloudBudgetGate({
        maxConcurrency: 1,
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1,
      });
      const ledger = new CloudDecisionLedger();
      const { OpenAiResponsesProvider } = await import("../openai-responses.js");

      const provider = new OpenAiResponsesProvider({
        model: "gpt-4o-mini",
        apiKey: "sk-proj-testkey1234567890abcdef1234567890",
        baseUrl: "https://api.openai.com/v1",
        timeoutMs: 5_000,
        maxOutputTokens: 256,
        maxRetries: 0,
        budget,
        ledger,
        // no fetchImpl -> live path, and no gate -> should throw
      });

      await expect(provider.decide(prompt("GPT-A"))).rejects.toThrow(
        /A PaidRequestGate is required for paid OpenAI requests/,
      );
    });

    it("Claude provider throws if required PaidRequestGate is absent for paid transport", async () => {
      const budget = new CloudBudgetGate({
        maxConcurrency: 1,
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1,
      });

      const provider = new ClaudeMessagesProvider({
        model: "claude-haiku-5-5",
        apiKey: "sk-ant-api03-testkey1234567890abcdef1234567890",
        timeoutMs: 5_000,
        maxInputTokens: 16_000,
        maxOutputTokens: 256,
        maxRetries: 0,
        budget,
        transport: {
          paid: true,
          ownsGate: false,
          create: vi.fn(),
        },
      });

      await expect(provider.decide(prompt("Claude-A"))).rejects.toThrow(
        /A PaidRequestGate is required for paid Claude requests/,
      );
    });

    it("approval with mismatched run ID refuses dispatch before send", async () => {
      const wrongRunGate = makeApprovedGate({ runId: "expected-run" }, "different-run");
      const { registry, openai } = offlineRegistry({
        runId: "expected-run",
        gate: wrongRunGate,
        allowPaidRequests: true,
      });

      await expect(registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow(
        new RegExp(PAID_RUN_APPROVAL_ENV),
      );
      expect(openai.calls).toHaveLength(0);
    });

    it("unset CIV_APPROVE_PAID_RUN refuses dispatch by default", async () => {
      const gate = PaidRequestGate.fromApproval(validApproval(), { env: {} });
      const { registry } = offlineRegistry({
        runId: RUN,
        gate,
        allowPaidRequests: true,
      });

      await expect(registry.providerFor("claude-a").decide(prompt("Claude-A"))).rejects.toThrow(
        new RegExp(PAID_RUN_APPROVAL_ENV),
      );
    });
  });

  describe("5. Wrong citizen/provider key", () => {
    it("rejects ChatGPT subscription token (sess-) for GPT citizen at registration", () => {
      expect(() =>
        offlineRegistry({
          resolveSecret: (ref) => (ref.env === "KEY_GPT_A" ? "sess-oauth-token-12345" : `synthetic-${ref.env}`),
        }),
      ).toThrow(/is not an allowed (gpt|OpenAI Platform API) key format/);
    });

    it("rejects JWT token (eyJ) for GPT citizen at registration", () => {
      expect(() =>
        offlineRegistry({
          resolveSecret: (ref) => (ref.env === "KEY_GPT_A" ? "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" : `synthetic-${ref.env}`),
        }),
      ).toThrow(/is not an allowed (gpt|OpenAI Platform API) key format/);
    });

    it("rejects Claude key format (sk-ant-) assigned to GPT citizen", () => {
      expect(() =>
        offlineRegistry({
          resolveSecret: (ref) => (ref.env === "KEY_GPT_A" ? "sk-ant-api03-wrong-family" : `synthetic-${ref.env}`),
        }),
      ).toThrow(/is not an allowed (gpt|OpenAI Platform API) key format/);
    });

    it("rejects OpenAI key format (sk-proj-) assigned to Claude citizen when paid allowed", () => {
      expect(() =>
        offlineRegistry({
          allowPaidRequests: true,
          resolveSecret: (ref) =>
            ref.env === "KEY_CLAUDE_A"
              ? "sk-proj-wrong-family-key-12345"
              : ref.env.startsWith("KEY_GPT")
              ? "sk-proj-valid-gpt-key-for-test-12345"
              : `sk-ant-api03-${ref.env}`,
        }),
      ).toThrow(/is not an allowed Claude Console API key format/);
    });
  });

  describe("6. Unknown usage after cancellation / missing usage", () => {
    it("response missing usage holds maximum attempt cost and permanently closes admissions", async () => {
      const store = createDurableTestSessionStore();
      const { registry } = offlineRegistry({
        runId: RUN,
        store,
        script: (citizen) => (citizen === "claude-a" ? { usage: null } : {}),
      });

      // Claude-A receives response with null usage -> unknown usage
      await expect(registry.providerFor("claude-a").decide(prompt("Claude-A"))).rejects.toThrow(
        /missing token usage/,
      );

      // Experiment is now permanently closed
      const accounting = registry.accounting();
      expect(accounting.experiment.closed).toBe(true);
      expect(accounting.experiment.heldUsd).toBeGreaterThan(0);

      // Subsequent attempt by another citizen (GPT-A) is rejected by closure
      await expect(registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow(
        /cloud admissions closed for this run/,
      );
    });
  });

  describe("7. Restart after partial budget reservation", () => {
    it("persists unverified holds across session restarts and blocks reopening", async () => {
      const store = createDurableTestSessionStore();

      // Session 1: citizen encounters 503 error, holding attempt cost
      const first = offlineRegistry({
        runId: RUN,
        store,
        script: () => ({ status: 503 }),
      });

      await expect(first.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
      const initialHold = first.registry.accounting().experiment.heldUsd;
      expect(initialHold).toBeGreaterThan(0);
      first.registry.closeAll();

      // Session 2 (restart): restores from store
      const restarted = offlineRegistry({
        runId: RUN,
        store,
        script: () => ({}), // returns 200 now
      });

      // Verify restored envelope matches prior hold
      const restartedAccounting = restarted.registry.accounting();
      expect(restartedAccounting.experiment.heldUsd).toBeCloseTo(initialHold, 5);
      expect(restartedAccounting.citizens["gpt-a"]!.unverifiedHoldUsd).toBeCloseTo(initialHold, 5);
    });

    it("refuses to restart if store records have been tampered with or are inconsistent with envelope", async () => {
      const store = createDurableTestSessionStore();
      const first = offlineRegistry({
        runId: RUN,
        store,
        script: () => ({}),
      });

      await first.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
      first.registry.closeAll();

      // Tamper with envelope to claim more requests than citizens have
      const env = store.loadEnvelope!()!;
      store.saveEnvelope!({ ...env, requestsUsed: 999 });

      expect(() => offlineRegistry({ runId: RUN, store })).toThrow(/less than envelope totals/);
    });
  });

  describe("8. 4 concurrent citizens sharing capped owner approval", () => {
    it("enforces shared request ceiling across all 4 citizens concurrently and refuses excess", async () => {
      // Gate permits exactly 3 total requests
      const gate = makeApprovedGate({ maxRequests: 3 });
      const { registry } = offlineRegistry({
        runId: RUN,
        gate,
        allowPaidRequests: true,
      });

      const citizens = ["gpt-a", "gpt-b", "claude-a", "claude-b"] as const;

      // Launch all 4 citizens concurrently
      const results = await Promise.allSettled(
        citizens.map((id) => registry.providerFor(id).decide(prompt(NAME[id]))),
      );

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      // Exactly 3 succeed, exactly 1 fails with ceiling exhaustion
      expect(fulfilled).toHaveLength(3);
      expect(rejected).toHaveLength(1);

      const rejectedReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(String(rejectedReason)).toMatch(/approved request ceiling is used up/);

      // Gate snapshot reflects exactly 3 taken, 1 denied
      expect(gate.snapshot).toMatchObject({
        requestsTaken: 3,
        denied: 1,
        approved: false,
      });
    });
  });

  describe("9. Injected transport attempting to bypass approval gate & no-double-take contract", () => {
    it("injected transport without ownsGate is intercepted by provider gate before dispatch (refusal)", async () => {
      const gate = makeApprovedGate({ maxRequests: 5 });
      gate.revoke("stop-injected-transport");

      const transportCreate = vi.fn();
      const budget = new CloudBudgetGate({
        maxConcurrency: 1,
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1,
      });

      const provider = new ClaudeMessagesProvider({
        model: "claude-haiku-5-5",
        apiKey: "sk-ant-api03-testkey1234567890abcdef1234567890",
        timeoutMs: 5_000,
        maxInputTokens: 16_000,
        maxOutputTokens: 256,
        maxRetries: 0,
        budget,
        gate,
        transport: {
          paid: false,
          ownsGate: false,
          create: transportCreate,
        },
      });

      await expect(provider.decide(prompt("Claude-A"))).rejects.toThrow(
        /Claude request not sent: .*stop-injected-transport/,
      );

      // Verify zero calls reached the injected transport
      expect(transportCreate).not.toHaveBeenCalled();
    });

    it("injected transport cannot bypass gate request ceiling", async () => {
      const gate = makeApprovedGate({ maxRequests: 1 });
      const validDecision = JSON.stringify({
        goal: "gather_food",
        priority: 0.5,
        reason: "hungry",
        targetCitizenId: null,
        communication: null,
      });

      const transportCreate = vi.fn(async () => ({
        id: "msg_injected_1",
        type: "message" as const,
        role: "assistant" as const,
        model: "claude-haiku-5-5",
        stop_reason: "end_turn" as const,
        stop_sequence: null,
        stop_details: null,
        content: [{ type: "text" as const, text: validDecision }],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      }));

      const budget = new CloudBudgetGate({
        maxConcurrency: 1,
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1,
      });

      const provider = new ClaudeMessagesProvider({
        model: "claude-haiku-5-5",
        apiKey: "sk-ant-api03-testkey1234567890abcdef1234567890",
        timeoutMs: 5_000,
        maxInputTokens: 16_000,
        maxOutputTokens: 256,
        maxRetries: 0,
        budget,
        gate,
        transport: {
          paid: false,
          ownsGate: false,
          create: transportCreate,
        },
      });

      // Attempt 1: consumes the 1 approved request
      const res1 = await provider.decide(prompt("Claude-A"));
      expect(res1.goal).toBe("gather_food");
      expect(transportCreate).toHaveBeenCalledTimes(1);
      expect(gate.snapshot.requestsTaken).toBe(1);

      // Attempt 2: rejected by provider gate; transport is NEVER invoked
      await expect(provider.decide(prompt("Claude-A"))).rejects.toThrow(
        /approved request ceiling is used up/,
      );
      expect(transportCreate).toHaveBeenCalledTimes(1);
      expect(gate.snapshot.denied).toBe(1);
    });

    it("ownsGate: true SDK transport consumes exactly 1 gate attempt per request (no double counting)", async () => {
      const gate = makeApprovedGate({ maxRequests: 2 });
      const validDecision = JSON.stringify({
        goal: "gather_food",
        priority: 0.5,
        reason: "hungry",
        targetCitizenId: null,
        communication: null,
      });

      const fakeFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "msg_sdk_1",
            type: "message",
            role: "assistant",
            model: "claude-haiku-5-5",
            stop_reason: "end_turn",
            stop_sequence: null,
            stop_details: null,
            content: [{ type: "text", text: validDecision }],
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const sdkTransport = createClaudeSdkTransport({
        apiKey: "sk-ant-api03-testkey1234567890abcdef1234567890",
        gate,
        timeoutMs: 5_000,
        fetchImpl: fakeFetch as unknown as typeof fetch,
      });

      expect(sdkTransport.ownsGate).toBe(true);

      const budget = new CloudBudgetGate({
        maxConcurrency: 1,
        maxRequestsPerRun: 5,
        spendAllowanceUsd: 1,
      });

      const provider = new ClaudeMessagesProvider({
        model: "claude-haiku-5-5",
        apiKey: "sk-ant-api03-testkey1234567890abcdef1234567890",
        timeoutMs: 5_000,
        maxInputTokens: 16_000,
        maxOutputTokens: 256,
        maxRetries: 0,
        budget,
        gate,
        transport: sdkTransport,
      });

      // Request 1
      const decision1 = await provider.decide(prompt("Claude-A"));
      expect(decision1.goal).toBe("gather_food");
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      // Invariant: exactly 1 request taken from gate, NOT 2!
      expect(gate.snapshot.requestsTaken).toBe(1);

      // Request 2
      const decision2 = await provider.decide(prompt("Claude-A"));
      expect(decision2.goal).toBe("gather_food");
      expect(fakeFetch).toHaveBeenCalledTimes(2);
      // Invariant: exactly 2 requests taken from gate
      expect(gate.snapshot.requestsTaken).toBe(2);

      // Request 3: ceiling is 2, so third request is refused by gate
      await expect(provider.decide(prompt("Claude-A"))).rejects.toThrow(
        /approved request ceiling is used up/,
      );
      // Fetch is NOT called for the refused request
      expect(fakeFetch).toHaveBeenCalledTimes(2);
      expect(gate.snapshot.denied).toBe(1);
    });
  });
});
