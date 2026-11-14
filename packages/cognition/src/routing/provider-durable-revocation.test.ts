import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CognitionPrompt } from "../schema.js";
import {
  CitizenProviderRegistry,
  createJsonFileCitizenSessionStore,
  type BudgetEnvelopeRecord,
} from "./citizen-registry.js";
import {
  OFFLINE_2V2_ASSIGNMENTS,
  createScriptedClaudeTransport,
  createScriptedOpenAiFetch,
} from "./offline-fixture.js";
import {
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  type PaidRequestApproval,
} from "./paid-request-gate.js";

/**
 * MISSION 2 — FIX S8: DURABLE EMERGENCY REVOCATION SUITE
 *
 * Verifies that owner revoke() is durably persisted, survives restarts,
 * fails closed on crash, preserves unverified budget holds without double counting,
 * and is strictly obeyed by both GPT and Claude citizens under offline file-backed session persistence.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "s8-revocation-"));
  dirs.push(d);
  return d;
};

const promptFor = (name: string): CognitionPrompt => ({
  citizenName: name,
  health: 20,
  hunger: 20,
  occupation: "miner",
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
  gameFacts: [],
});

describe("Mission 2 / S8: Durable emergency revocation across process restarts", () => {
  it("Requirement 1: Revoke is persisted to file-backed session store before reporting completion", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const store = createJsonFileCitizenSessionStore(sessionFile);
    const runId = "s8-persist-run-1";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-001",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store,
    });

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const claudeTransports = new Map<string, ReturnType<typeof createScriptedClaudeTransport>>();

    const registry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: (assignment) => {
        const transport = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));
        claudeTransports.set(assignment.citizenId, transport);
        return transport;
      },
    });

    // Perform one decision before emergency stop
    await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
    expect(openai.calls.length).toBe(1);

    // Trigger owner emergency revocation
    gate.revoke("critical security tripwire fired");

    // Must be synchronously persisted before revoke() completion
    const raw = readFileSync(sessionFile, "utf8");
    const parsed = JSON.parse(raw);
    const envelope = parsed.__envelope__ as BudgetEnvelopeRecord;

    expect(envelope).toBeDefined();
    expect(envelope.closedReason).toContain("paid request approval was revoked: critical security tripwire fired");
    expect(envelope.revocation).toBeDefined();
    expect(envelope.revocation?.reason).toBe("critical security tripwire fired");
    expect(envelope.revocation?.ownerApprovalReference).toBe("AUTH-S8-001");
    expect(envelope.revocation?.runId).toBe(runId);

    // Every citizen record on disk must reflect the closure
    expect(parsed["gpt-a"]?.experimentClosedReason).toContain("paid request approval was revoked");
    expect(parsed["claude-a"]?.experimentClosedReason).toContain("paid request approval was revoked");
  });

  it("Requirement 2 & 3: Restart with the same run and approval refuses new paid dispatch", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-restart-run-2";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-002",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    // Run 1: Active execution then owner emergency revocation
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });

      const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
      const registry = new CitizenProviderRegistry({
        runId,
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        store,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: openai.fetchImpl,
        claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
      });

      await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
      expect(openai.calls.length).toBe(1);

      gate.revoke("emergency stop by supervisor");
      registry.closeAll();
    }

    // Run 2: Process restart with the same run and approval
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });

      const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
      const claude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

      const registry = new CitizenProviderRegistry({
        runId,
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        store,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: openai.fetchImpl,
        claudeTransportFor: () => claude,
      });

      // Refusal is immediate upon construction
      expect(gate.isRevoked()).toBe(true);
      expect(gate.refusal()).toContain("paid request approval was revoked");
      expect(registry.accounting().experiment.closed).toBe(true);

      // Both GPT and Claude refuse new paid dispatches
      await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();
      await expect(registry.providerFor("claude-a").decide(promptFor("Claude-A"))).rejects.toThrow();

      // Zero new requests reached either transport
      expect(openai.calls.length).toBe(0);
      expect(claude.calls.length).toBe(0);
      registry.closeAll();
    }
  });

  it("Requirement 4: Crash / exception during revocation fails closed", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-crash-run-3";

    const baseStore = createJsonFileCitizenSessionStore(sessionFile);
    // Faulty store that throws when saveEnvelope is called during revocation
    const failingStore = {
      ...baseStore,
      saveEnvelope: () => {
        throw new Error("Disk I/O failure or crash during envelope write");
      },
    };

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-003",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store: failingStore,
    });

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const registry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store: failingStore,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
    });

    // Revocation encounters the store crash
    gate.revoke("crash test stop");

    // Must still fail closed in memory
    expect(gate.isRevoked()).toBe(true);
    expect(gate.signal.aborted).toBe(true);
    expect(registry.accounting().experiment.closed).toBe(true);

    await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();
    expect(openai.calls.length).toBe(0);
  });

  it("Requirement 5: Valid new authorization requires explicit owner action with new approval reference", async () => {
    const dir = tmp();
    const oldSessionFile = join(dir, "old-sessions.json");
    const newSessionFile = join(dir, "new-sessions.json");

    // 1. Old run gets revoked
    const oldApproval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-OLD-001",
      runId: "old-run",
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const oldStore = createJsonFileCitizenSessionStore(oldSessionFile);
    const oldGate = PaidRequestGate.fromApproval(oldApproval, {
      env: { [PAID_RUN_APPROVAL_ENV]: "old-run" },
      store: oldStore,
    });
    oldGate.revoke("owner stop old run");

    // Attempting to reuse old session store with old approval fails closed
    const retryGate = PaidRequestGate.fromApproval(oldApproval, {
      env: { [PAID_RUN_APPROVAL_ENV]: "old-run" },
      store: oldStore,
    });
    expect(retryGate.isRevoked()).toBe(true);

    // 2. Explicit owner action: new approval reference, new runId, clean session store
    const newApproval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-NEW-002",
      runId: "new-authorized-run",
      maxRequests: 15,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const newStore = createJsonFileCitizenSessionStore(newSessionFile);
    const newGate = PaidRequestGate.fromApproval(newApproval, {
      env: { [PAID_RUN_APPROVAL_ENV]: "new-authorized-run" },
      store: newStore,
    });

    expect(newGate.isRevoked()).toBe(false);
    expect(newGate.refusal()).toBeUndefined();
    expect(newGate.snapshot.approved).toBe(true);
  });

  it("Requirement 6: No double counting or loss of unverified budget holds across restart", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-accounting-run-4";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-004",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    let firstSpendUsd = 0;
    let firstHeldUsd = 0;

    // Run 1: One valid call, one unverified call (usage omitted -> hold created)
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });

      let callIdx = 0;
      const openai = createScriptedOpenAiFetch(() => {
        callIdx += 1;
        // First call normal usage, second call missing usage (triggers cost unverified hold)
        return callIdx === 1 ? { usage: { input: 1000, output: 200 } } : { usage: null };
      });

      const registry = new CitizenProviderRegistry({
        runId,
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        store,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: openai.fetchImpl,
        claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
      });

      await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
      // Second decision fails due to missing usage and sets unverified hold
      await registry.providerFor("gpt-a").decide(promptFor("GPT-A")).catch(() => undefined);

      const acc1 = registry.accounting();
      firstSpendUsd = acc1.experiment.spendUsd;
      firstHeldUsd = acc1.experiment.heldUsd;

      expect(firstSpendUsd).toBeGreaterThan(0);
      expect(firstHeldUsd).toBeGreaterThan(0);

      gate.revoke("operator audit stop");
      registry.closeAll();
    }

    // Run 2: Restart and reconcile
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });

      const registry = new CitizenProviderRegistry({
        runId,
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        store,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: createScriptedOpenAiFetch(() => ({ goal: "gather_wood" })).fetchImpl,
        claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
      });

      const acc2 = registry.accounting();
      // Spend and holds are preserved exactly; no double counting and no loss
      expect(acc2.experiment.spendUsd).toBeCloseTo(firstSpendUsd, 6);
      expect(acc2.experiment.heldUsd).toBeCloseTo(firstHeldUsd, 6);
      expect(acc2.experiment.closed).toBe(true);
      registry.closeAll();
    }
  });

  it("Requirement 7: GPT and Claude both obey the persisted stop", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-both-providers-5";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-005",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const store = createJsonFileCitizenSessionStore(sessionFile);
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store,
    });

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const claudeTransport = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    const registry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claudeTransport,
    });

    // Revoke before dispatch
    gate.revoke("stop both providers");

    // Both fail closed
    await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();
    await expect(registry.providerFor("gpt-b").decide(promptFor("GPT-B"))).rejects.toThrow();
    await expect(registry.providerFor("claude-a").decide(promptFor("Claude-A"))).rejects.toThrow();
    await expect(registry.providerFor("claude-b").decide(promptFor("Claude-B"))).rejects.toThrow();

    expect(openai.calls.length).toBe(0);
    expect(claudeTransport.calls.length).toBe(0);
  });
});
