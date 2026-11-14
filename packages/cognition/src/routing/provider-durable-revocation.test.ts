import { createDurableTestSessionStore } from "../testing/durable-session-fixture.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("Requirement 4: Deterministic 8-step negative test: failed persistence across restart guarantees zero new provider sends", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-step8-fail-persist-run";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-004-STEP8",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    let failWrites = false;
    const baseStore = createJsonFileCitizenSessionStore(sessionFile);
    const interceptingStore: typeof baseStore = {
      ...baseStore,
      persistRevocation: (approval,record) => {
        if (failWrites) throw new Error("Disk write forced to fail during revocation");
        return baseStore.persistRevocation!(approval,record);
      },
      load: (id) => baseStore.load(id),
      save: (record) => {
        if (failWrites) throw new Error("Disk write forced to fail during revocation");
        baseStore.save(record);
      },
      loadEnvelope: () => baseStore.loadEnvelope?.(),
      saveEnvelope: (env) => {
        if (failWrites) throw new Error("Disk write forced to fail during revocation");
        baseStore.saveEnvelope?.(env);
      },
    };

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const claude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    // Step 1: Persist a currently authorized session
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store: interceptingStore,
    });

    const registry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store: interceptingStore,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claude,
    });

    // Step 2: Start GPT and Claude with fake transports (dispatch initial call)
    await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
    expect(openai.calls.length).toBe(1);

    // Verify envelope on disk recorded the active approval and initial dispatch
    const preRevoke = JSON.parse(readFileSync(sessionFile, "utf8"));
    expect(preRevoke.__envelope__.requestsUsed).toBe(1);
    expect(preRevoke.__envelope__.activeApprovalReference).toBe("AUTH-S8-004-STEP8");
    expect(preRevoke.__envelope__.revocation).toBeUndefined();

    // Step 3: Trigger owner revoke & Step 4: Force all revocation persistence writes to fail
    failWrites = true;
    const revokeResult = gate.revoke("emergency supervisor shutdown");

    // Mission 2 honest failure semantics: persistence failure is truthfully recorded
    expect(revokeResult.persisted).toBe(false);
    expect(gate.snapshot.revocationPersisted).toBe(false);
    expect(gate.snapshot.durable).toBe(false);
    expect(gate.isRevoked()).toBe(true);
    expect(gate.signal.aborted).toBe(true);
    expect(registry.accounting().experiment.closed).toBe(true);

    // Immediate in-memory ticks are cancelled
    await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();

    // Step 5: Destroy the old registry and gate
    registry.closeAll();

    // Step 6: Reopen the original store (where disk write failed, so revocation record is absent)
    failWrites = false; // Restore normal disk access
    const diskContent = JSON.parse(readFileSync(sessionFile, "utf8"));
    expect(diskContent.__envelope__.revocation).toBeUndefined();
    expect(diskContent.__envelope__.requestsUsed).toBe(1);

    const freshStore = createJsonFileCitizenSessionStore(sessionFile);

    // Step 7: Recreate the same run with the same approval (simulating fresh process reboot)
    const freshGate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store: freshStore,
    });

    // Defensible reboot authorization protocol: fresh process gate detects unclosed prior session
    // and refuses reuse of approval reference without claiming durable revocation was previously saved.
    expect(freshGate.isRevoked()).toBe(true);
    expect(freshGate.snapshot.revocationPersisted).toBe(false);
    expect(freshGate.snapshot.durable).toBe(false);
    expect(freshGate.refusal()).toContain("reboot requires fresh explicit owner approval");

    const freshOpenAi = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const freshClaude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    const freshRegistry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate: freshGate,
      store: freshStore,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: freshOpenAi.fetchImpl,
      claudeTransportFor: () => freshClaude,
    });

    expect(freshRegistry.accounting().experiment.closed).toBe(true);

    // Step 8: Attempt dispatch -> Expected safety requirement: ZERO new provider sends
    await expect(freshRegistry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();
    await expect(freshRegistry.providerFor("claude-a").decide(promptFor("Claude-A"))).rejects.toThrow();

    expect(freshOpenAi.calls.length).toBe(0);
    expect(freshClaude.calls.length).toBe(0);

    freshRegistry.closeAll();
  });

  it("Requirement 4b: Negative control: corrupt or malformed store file fails closed across restart with zero sends", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-corrupt-file-run";

    // Write malformed JSON directly to disk
    writeFileSync(sessionFile, "{\n  \"__envelope__\": {\n    \"schemaVersion\": 1,\n    corrupt_unparseable_json");

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-CORRUPT",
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
    const claude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    // Fails closed upon gate revocation check and registry construction throws rather than dispatching
    expect(gate.isRevoked()).toBe(true);
    expect(gate.snapshot.revocationPersisted).toBe(false);
    expect(gate.snapshot.durable).toBe(false);

    expect(() => new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claude,
    })).toThrow();

    expect(openai.calls.length).toBe(0);
    expect(claude.calls.length).toBe(0);
  });

  it("Requirement 4c: Negative control: partially written / truncated store file fails closed across restart with zero sends", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-truncated-file-run";

    // Write truncated JSON simulating unexpected crash mid-write
    writeFileSync(sessionFile, "{\"__envelope__\": {\"schemaVersion\": 1, \"spendAllowanceUsd\": 1.0, \"requestsUsed\": 2, ");

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-TRUNCATED",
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
    const claude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    expect(gate.isRevoked()).toBe(true);
    expect(gate.snapshot.revocationPersisted).toBe(false);
    expect(gate.snapshot.durable).toBe(false);

    expect(() => new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claude,
    })).toThrow();

    expect(openai.calls.length).toBe(0);
    expect(claude.calls.length).toBe(0);
  });

  it("Requirement 4d: Negative control: unreadable store during check fails closed with zero sends", async () => {
    const runId = "s8-unreadable-store-run";
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-UNREADABLE",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const faultyStore = {
      load: () => {
        throw new Error("EACCES: permission denied");
      },
      save: () => {
        throw new Error("EACCES: permission denied");
      },
      loadEnvelope: () => {
        throw new Error("EACCES: permission denied");
      },
      saveEnvelope: () => {
        throw new Error("EACCES: permission denied");
      },
    };

    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store: faultyStore,
    });

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const claude = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    expect(gate.isRevoked()).toBe(true);
    expect(gate.snapshot.revocationPersisted).toBe(false);
    expect(gate.snapshot.durable).toBe(false);

    expect(() => new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store: faultyStore,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claude,
    })).toThrow();

    expect(openai.calls.length).toBe(0);
    expect(claude.calls.length).toBe(0);
  });

  it("Requirement 4e: Concurrent accounting writes cannot overwrite or strip persisted revocation", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-concurrent-overwrite-defense";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-CONCURRENT",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const store = createJsonFileCitizenSessionStore(sessionFile);
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
      store,
    });

    // 1. Initial revocation succeeds and persists to disk
    const revokeResult = gate.revoke("tripwire emergency stop");
    expect(revokeResult.persisted).toBe(true);
    expect(gate.snapshot.revocationPersisted).toBe(true);
    expect(gate.snapshot.durable).toBe(true);

    const persisted1 = JSON.parse(readFileSync(sessionFile, "utf8"));
    expect(persisted1.__envelope__.revocation).toBeDefined();
    expect(persisted1.__envelope__.revocation.reason).toBe("tripwire emergency stop");

    // 2. Simulate concurrent or in-flight write attempting to save an envelope without revocation
    store.saveEnvelope?.({
      schemaVersion: 1,
      spendAllowanceUsd: 1.0,
      maxRequests: 20,
      spendUsd: 0.05,
      heldUsd: 0,
      requestsUsed: 1,
      closedReason: "standard closure lacking revocation",
      lastRunId: runId,
      updatedAt: new Date().toISOString(),
    });

    // 3. The revocation on disk MUST be preserved and NOT stripped
    const persisted2 = JSON.parse(readFileSync(sessionFile, "utf8"));
    expect(persisted2.__envelope__.revocation).toBeDefined();
    expect(persisted2.__envelope__.revocation.reason).toBe("tripwire emergency stop");
    expect(persisted2.__envelope__.closedReason).toContain("paid request approval was revoked");
  });

  it("Requirement 4f: Defensible reboot protocol: reauthorization permits dispatch only when explicit rebootApproved is set on unrevoked store", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "s8-reboot-protocol-run";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-S8-REBOOT",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    // Phase 1: Run dispatches one request and is stopped normally without revocation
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
      registry.closeAll();
    }

    // Phase 2: Fresh reboot without rebootApproved: true is strictly denied
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });
      expect(gate.isRevoked()).toBe(true);
      expect(gate.refusal()).toContain("reboot requires fresh explicit owner approval");
    }

    // Phase 3: Owner explicitly supplies reauthorization via rebootApproved: true
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const rebootApproval: PaidRequestApproval = {
        ...approval,
        rebootApproved: true,
      };
      const gate = PaidRequestGate.fromApproval(rebootApproval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });
      expect(gate.isRevoked()).toBe(false);
      expect(gate.refusal()).toBeUndefined();
      expect(gate.snapshot.approved).toBe(true);

      const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
      const registry = new CitizenProviderRegistry({
        runId,
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        approval: rebootApproval,
        store,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: openai.fetchImpl,
        claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
      });

      await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
      expect(openai.calls.length).toBe(1);

      // Now emergency revoke this active reboot
      gate.revoke("owner audit revocation");
      registry.closeAll();
    }

    // Phase 4: Once durably revoked on disk, even rebootApproved: true cannot bypass revocation
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const rebootApproval: PaidRequestApproval = {
        ...approval,
        rebootApproved: true,
      };
      const gate = PaidRequestGate.fromApproval(rebootApproval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });
      expect(gate.isRevoked()).toBe(true);
      expect(gate.refusal()).toContain("paid request approval was revoked");
    }
  });

  it("Requirement 4g: XP2 - Restoring a citizen under a changed citizenName is refused as an identity violation", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const store = createJsonFileCitizenSessionStore(sessionFile);
    const runId = "xp2-name-continuity-run";

    // 1. First run creates citizen 'gpt-a' with name 'GPT_A'
    const initialAssignments = [
      { ...OFFLINE_2V2_ASSIGNMENTS[0]!, citizenName: "GPT_A" },
      OFFLINE_2V2_ASSIGNMENTS[2]!,
    ];

    const reg1 = new CitizenProviderRegistry({
      runId,
      assignments: initialAssignments,
      store,
      experiment: { maxConcurrency: 2, maxRequestsPerRun: 10, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: createScriptedOpenAiFetch(() => ({ goal: "gather_wood" })).fetchImpl,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
    });
    reg1.closeAll();

    // 2. Restart under different spelling 'GPT-A' (same citizenId 'gpt-a') must be refused
    const driftedAssignments = [
      { ...OFFLINE_2V2_ASSIGNMENTS[0]!, citizenName: "GPT-A" },
      OFFLINE_2V2_ASSIGNMENTS[2]!,
    ];

    expect(() => new CitizenProviderRegistry({
      runId: "xp2-drift-run-2",
      assignments: driftedAssignments,
      store: createJsonFileCitizenSessionStore(sessionFile),
      experiment: { maxConcurrency: 2, maxRequestsPerRun: 10, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: createScriptedOpenAiFetch(() => ({ goal: "gather_wood" })).fetchImpl,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
    })).toThrow(/citizen gpt-a was named 'GPT_A'; refusing to continue as 'GPT-A'/);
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

describe("Priority 2: Approval and Run ID mismatch protection", () => {
  it("rejects registry construction when approval runId does not match registry runId", () => {
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-MISMATCH-1",
      runId: "run-approval-xyz",
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    expect(() => {
      new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
        runId: "run-registry-abc",
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        approval,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
      });
    }).toThrow(/approval runId 'run-approval-xyz' does not match registry runId 'run-registry-abc'/);
  });

  it("rejects registry construction when gate approval runId does not match registry runId", () => {
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-MISMATCH-2",
      runId: "run-gate-approved",
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: "run-gate-approved" },
    });
    expect(() => {
      new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
        runId: "run-different-registry",
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        gate,
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
      });
    }).toThrow(/gate approval runId 'run-gate-approved' does not match registry runId 'run-different-registry'/);
  });

  it("PaidRequestGate refusal and take reject mismatched runId before any send", () => {
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-MISMATCH-3",
      runId: "run-approved-123",
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: "run-approved-123" },
    });

    // Mismatched expected runId is refused
    expect(gate.refusal("run-different-456")).toContain("does not match runtime runId");
    expect(gate.take("run-different-456")).toContain("does not match runtime runId");
    expect(gate.snapshot.requestsTaken).toBe(0);

    // Matching runId passes
    expect(gate.refusal("run-approved-123")).toBeUndefined();
    expect(gate.take("run-approved-123")).toBeUndefined();
    expect(gate.snapshot.requestsTaken).toBe(1);
  });

  it("model-supplied run ID is ignored and runtimeDecisionBinding binds runtime-owned run identity", async () => {
    const runId = "runtime-owned-run-999";
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-MODEL-RUN-01",
      runId,
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
    });

    const openai = createScriptedOpenAiFetch(() => ({
      goal: "gather_wood",
      // Adversarial model reply attempts to spoof run identity
      runId: "model-forged-run-identity",
      run_id: "another-forged-run",
      priority: 0.9,
    }));

    const registry = new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
    });

    const { runtimeDecisionBinding } = await import("./citizen-registry.js");
    const decision = await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));

    // Spoofed run IDs on the decision object itself are stripped
    expect((decision as Record<string, unknown>).runId).toBeUndefined();
    expect((decision as Record<string, unknown>).run_id).toBeUndefined();

    // The runtime decision binding strictly reflects the runtime-owned run identity
    const binding = runtimeDecisionBinding(decision);
    expect(binding).toBeDefined();
    expect(binding?.runId).toBe(runId);
    expect(binding?.citizenId).toBe("gpt-a");
  });
});

describe("Priority 3: Regression protection & revocation lifecycle", () => {
  it("Revoke during retry backoff halts execution and retried request is never sent", async () => {
    let callCount = 0;
    const runId = "retry-revoke-run";
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-RETRY-01",
      runId,
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
    });

    // Custom fetch that returns 503 with retry-after on first attempt
    const fetchImpl = async () => {
      callCount += 1;
      return new Response(JSON.stringify({ error: { message: "Service Unavailable" } }), {
        status: 503,
        headers: { "retry-after": "1" },
      });
    };

    const patientAssignments = OFFLINE_2V2_ASSIGNMENTS.map((a) => ({
      ...a,
      timeoutMs: 10_000,
      maxRetries: 2,
    }));

    const registry = new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
      runId,
      assignments: patientAssignments,
      gate,
      experiment: { maxConcurrency: 2, maxRequestsPerRun: 10, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      retryBaseDelayMs: 200,
      fetchImpl: fetchImpl as never,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
    });

    const pending = registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
    pending.catch(() => undefined);

    // Wait until first attempt happens
    await new Promise((r) => setTimeout(r, 50));
    expect(callCount).toBe(1);

    // Revoke while in backoff delay
    gate.revoke("owner revoked during retry backoff");

    await expect(pending).rejects.toThrow();

    // Verify retry was NOT sent
    expect(callCount).toBe(1);
  });

  it("Revoke, crash, restart, then retry: persisted stop survives and refuses dispatch", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "crash-restart-run";

    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-CRASH-01",
      runId,
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    // Phase 1: start, revoke (simulating crash immediately after persistence)
    {
      const store = createJsonFileCitizenSessionStore(sessionFile);
      const gate = PaidRequestGate.fromApproval(approval, {
        env: { [PAID_RUN_APPROVAL_ENV]: runId },
        store,
      });
      gate.revoke("crash simulation emergency stop");
    }

    // Phase 2: process restarts with same run & approval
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
        experiment: { maxConcurrency: 4, maxRequestsPerRun: 10, spendAllowanceUsd: 1.0 },
        resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
        allowPaidRequests: true,
        fetchImpl: openai.fetchImpl,
        claudeTransportFor: () => createScriptedClaudeTransport(() => ({ goal: "mine_stone" })),
      });

      // Refuses dispatch
      await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow(/revok/);
      await expect(registry.providerFor("claude-a").decide(promptFor("Claude-A"))).rejects.toThrow(/revok/);
      expect(openai.calls.length).toBe(0);
    }
  });

  it("Four concurrent citizens: simultaneous ticks stop cleanly upon revoke with no leaks across boundaries", async () => {
    const runId = "concurrent-4-citizens-stop";
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-4C-STOP",
      runId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
    });

    let callsStarted = 0;
    const hangUntilAbort = async (signal?: AbortSignal) => {
      callsStarted += 1;
      return new Promise<never>((_, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };

    const openai = {
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        return hangUntilAbort(init?.signal as AbortSignal);
      }) as typeof fetch,
    };

    const claudeTransport = {
      create: async (_req: unknown, { signal }: { signal: AbortSignal }) => {
        return hangUntilAbort(signal);
      },
    };

    const registry = new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claudeTransport as never,
    });

    // Start 4 decisions in parallel
    const p1 = registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
    const p2 = registry.providerFor("gpt-b").decide(promptFor("GPT-B"));
    const p3 = registry.providerFor("claude-a").decide(promptFor("Claude-A"));
    const p4 = registry.providerFor("claude-b").decide(promptFor("Claude-B"));
    const pending = [p1, p2, p3, p4];
    pending.forEach((p) => p.catch(() => undefined));

    // Wait until requests are in flight
    await new Promise((r) => setTimeout(r, 60));
    expect(callsStarted).toBeGreaterThanOrEqual(2);

    // Revoke gate while in flight
    gate.revoke("stop all 4 citizens concurrently");

    const results = await Promise.allSettled(pending);
    for (const r of results) {
      expect(r.status).toBe("rejected");
    }

    // Subsequent tick for any citizen fails immediately
    await expect(registry.providerFor("gpt-a").decide(promptFor("GPT-A"))).rejects.toThrow();
    await expect(registry.providerFor("claude-a").decide(promptFor("Claude-A"))).rejects.toThrow();
  });

  it("SDK and injected Claude transports: single-take contract strictly preserved (no double debit)", async () => {
    const runId = "single-take-contract";
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-SINGLE-TAKE",
      runId,
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
    });

    let transportCalls = 0;
    // SDK-style transport with ownsGate: true
    const sdkTransport = {
      paid: true,
      ownsGate: true,
      async create() {
        transportCalls += 1;
        // In guardedFetch, options.gate.take() is called exactly once
        const refusal = gate.take(runId);
        if (refusal) throw new Error(refusal);
        return {
          id: "msg_sdk_1",
          model: "claude-haiku-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ goal: "mine_stone", priority: 0.8, reason: "Mining stone for tools" }) }],
          usage: { input_tokens: 50, output_tokens: 20 },
        };
      },
    };

    const registry = new CitizenProviderRegistry({
      store:createDurableTestSessionStore(),
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS.filter((a) => a.citizenId === "claude-a"),
      gate,
      experiment: { maxConcurrency: 2, maxRequestsPerRun: 10, spendAllowanceUsd: 1.0 },
      resolveSecret: () => "sk-ant-api03-valid-key-for-single-take",
      allowPaidRequests: true,
      claudeTransportFor: () => sdkTransport,
    });

    await registry.providerFor("claude-a").decide(promptFor("Claude-A"));

    expect(transportCalls).toBe(1);
    // Exactly 1 gate slot consumed, not 2
    expect(gate.snapshot.requestsTaken).toBe(1);
  });

  it("No credential leakage: resolved API keys never leak into session records or store events", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "sessions.json");
    const runId = "no-leak-run";
    const store = createJsonFileCitizenSessionStore(sessionFile);
    const approval: PaidRequestApproval = {
      ownerApprovalReference: "AUTH-NO-LEAK",
      runId,
      maxRequests: 10,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const gate = PaidRequestGate.fromApproval(approval, {
      env: { [PAID_RUN_APPROVAL_ENV]: runId },
    });

    const secretGpt = "sk-proj-super-secret-key-that-must-never-leak-123456789";
    const secretClaude = "sk-ant-api03-super-secret-claude-key-that-must-never-leak-987654321";

    const openai = createScriptedOpenAiFetch(() => ({ goal: "gather_wood" }));
    const claudeTransport = createScriptedClaudeTransport(() => ({ goal: "mine_stone" }));

    const registry = new CitizenProviderRegistry({
      runId,
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      gate,
      store,
      experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1.0 },
      resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? `${secretClaude}-${ref.env}` : `${secretGpt}-${ref.env}`),
      allowPaidRequests: true,
      fetchImpl: openai.fetchImpl,
      claudeTransportFor: () => claudeTransport,
    });

    await registry.providerFor("gpt-a").decide(promptFor("GPT-A"));
    await registry.providerFor("claude-a").decide(promptFor("Claude-A"));

    // Inspect persisted session file on disk
    const sessionRaw = readFileSync(sessionFile, "utf8");
    expect(sessionRaw).not.toContain(secretGpt);
    expect(sessionRaw).not.toContain(secretClaude);

    // Inspect evidence log
    const evidenceLog = registry.evidenceLog();
    const evidenceRaw = JSON.stringify(evidenceLog);
    expect(evidenceRaw).not.toContain(secretGpt);
    expect(evidenceRaw).not.toContain(secretClaude);
  });
});
