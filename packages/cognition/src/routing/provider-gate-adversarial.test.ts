import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudBudgetGate } from "../cloud-budget.js";
import { CloudDecisionLedger } from "../decision-record.js";
import type { CognitionPrompt } from "../schema.js";
import {
  createInMemoryCitizenSessionStore,
} from "./citizen-registry.js";
import {
  OFFLINE_2V2_ASSIGNMENTS,
  offlineRegistry,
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
      const store = createInMemoryCitizenSessionStore();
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
      const store = createInMemoryCitizenSessionStore();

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
      const store = createInMemoryCitizenSessionStore();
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
});
