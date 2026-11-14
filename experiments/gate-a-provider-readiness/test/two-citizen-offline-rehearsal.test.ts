import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createJsonFileCitizenSessionStore,
  type CitizenAssignment,
} from "@civ/cognition/routing";
import { createEvent } from "@civ/shared";
import {
  GateAOfflineHarness,
  DEFAULT_1V1_ASSIGNMENTS,
} from "../src/provider-harness.js";
import { openaiWire, claudeWire, until } from "../src/rehearsal-runner.js";

const networkGuard = vi.fn(() => {
  throw new Error("REAL NETWORK ATTEMPTED: Test failed offline safety boundary");
});

const withHeuristicFallback: readonly CitizenAssignment[] = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({
  ...a,
  fallback: { kind: "heuristic" as const },
}));

describe("Two-Citizen Offline End-to-End Rehearsal (Mission 3)", () => {
  const harnesses: GateAOfflineHarness[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    networkGuard.mockClear();
    vi.stubGlobal("fetch", networkGuard);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    expect(networkGuard).not.toHaveBeenCalled();

    for (const h of harnesses.splice(0)) {
      await h.stop().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHarness(options = {}) {
    const h = new GateAOfflineHarness(options);
    harnesses.push(h);
    return h;
  }

  function createTempDir(prefix = "rehearsal-") {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("1. Both citizens make decisions concurrently without race conditions or deadlocks", async () => {
    const h = createHarness();
    await h.init();

    h.openaiTransport.setResponder(() => ({
      goal: "craft_tools",
      priority: 0.9,
      reason: "need tools for mining",
      usage: { input_tokens: 200, output_tokens: 30 },
    }));

    h.claudeTransport.setResponder(() => ({
      goal: "explore",
      priority: 0.8,
      reason: "exploring surrounding biome",
      usage: { input_tokens: 250, output_tokens: 35 },
    }));

    // Trigger both decisions concurrently
    await Promise.all([
      h.tickCitizenOnly("gpt-a"),
      h.tickCitizenOnly("claude-a"),
    ]);
    await h.waitForPendingOps();

    // Verify both transports received requests
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);

    // Verify both decisions were processed
    const gptRuntime = h.getCitizenRuntime("gpt-a");
    const claudeRuntime = h.getCitizenRuntime("claude-a");
    expect(gptRuntime?.pendingLlm?.goal).toBe("craft_tools");
    expect(claudeRuntime?.pendingLlm?.goal).toBe("explore");

    // Check evidence log recorded both concurrent decisions
    const evidence = h.evidenceLog;
    expect(evidence.some((e) => e.citizenId === "gpt-a" && e.outcome === "decided")).toBe(true);
    expect(evidence.some((e) => e.citizenId === "claude-a" && e.outcome === "decided")).toBe(true);
  });

  it("2. Isolated prompt contexts and memories: neither citizen can observe or access the other's state", async () => {
    const h = createHarness();
    await h.init();

    // Set distinctive private observations for each citizen
    h.setObservation("gpt-a", {
      inventory: [{ name: "oak_log", count: 7 }],
      health: 20,
      food: 15,
    });
    h.setObservation("claude-a", {
      inventory: [{ name: "cobblestone", count: 24 }],
      health: 14,
      food: 9,
    });

    const gptSecret = "COORDINATES_VAULT_GPT_X100_Z200";
    const claudeSecret = "SECRET_SAFEHOUSE_CLAUDE_X999_Z888";

    // Record private memory in civilization store for gpt-a
    const gptEvent = createEvent("TaskCompleted", { summary: gptSecret, visibility: { class: "actor_private" } }, "gpt-a");
    h.store.appendEvent(gptEvent);
    h.store.addMemory(
      { id: "m-gpt-1", citizenId: "gpt-a", kind: "episodic", content: gptSecret, importance: 1, createdAt: new Date().toISOString() },
      { sourceEventId: gptEvent.id },
    );

    // Record private memory in civilization store for claude-a
    const claudeEvent = createEvent("TaskCompleted", { summary: claudeSecret, visibility: { class: "actor_private" } }, "claude-a");
    h.store.appendEvent(claudeEvent);
    h.store.addMemory(
      { id: "m-claude-1", citizenId: "claude-a", kind: "episodic", content: claudeSecret, importance: 1, createdAt: new Date().toISOString() },
      { sourceEventId: claudeEvent.id },
    );

    h.openaiTransport.setResponder(() => ({ goal: "gather_food" }));
    h.claudeTransport.setResponder(() => ({ goal: "mine_stone" }));

    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");

    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);

    const gptPrompt = JSON.stringify(h.openaiTransport.calls[0]!.body);
    const claudePrompt = JSON.stringify(h.claudeTransport.calls[0]!.body);

    // Verify GPT prompt contains GPT's inventory and private observation, but NOT Claude's
    expect(gptPrompt).toContain("oak_log");
    expect(gptPrompt).toContain(gptSecret);
    expect(gptPrompt).not.toContain("cobblestone");
    expect(gptPrompt).not.toContain(claudeSecret);

    // Verify Claude prompt contains Claude's inventory and private observation, but NOT GPT's
    expect(claudePrompt).toContain("cobblestone");
    expect(claudePrompt).toContain(claudeSecret);
    expect(claudePrompt).not.toContain("oak_log");
    expect(claudePrompt).not.toContain(gptSecret);
  });

  it("3. Distinct provider routing and credentials: zero cross-routing or shared API keys", async () => {
    const h = createHarness();
    await h.init();

    h.openaiTransport.setResponder(() => ({ goal: "craft_tools" }));
    h.claudeTransport.setResponder(() => ({ goal: "build_shelter" }));

    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");

    // OpenAI routing check
    expect(h.openaiTransport.calls).toHaveLength(1);
    const openAiCall = h.openaiTransport.calls[0]!;
    expect(openAiCall.url).toContain("api.openai.com/v1/responses");
    expect(openAiCall.apiKey).toBe("sk-proj-offline-openai-synthetic-key");

    // Claude routing check
    expect(h.claudeTransport.calls).toHaveLength(1);
    const claudeCall = h.claudeTransport.calls[0]!;
    expect(claudeCall.url).toContain("api.anthropic.com/v1/messages");
    expect(claudeCall.apiKey).toBe("sk-ant-api03-offline-claude-synthetic-key");
  });

  it("4. Persisted decisions attributed to correct citizen with model provenance", async () => {
    const h = createHarness();
    await h.init();

    h.openaiTransport.setResponder(() => ({
      goal: "gather_wood",
      priority: 0.85,
      reason: "need wood for construction",
    }));
    h.claudeTransport.setResponder(() => ({
      goal: "mine_stone",
      priority: 0.75,
      reason: "stone supply needed",
    }));

    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");

    const decisions = h.decisions();
    const gptDecision = decisions.find((d) => d.citizenId === "gpt-a");
    const claudeDecision = decisions.find((d) => d.citizenId === "claude-a");

    expect(gptDecision).toBeDefined();
    expect(gptDecision?.goal).toBe("gather_wood");
    expect(gptDecision?.provider).toBe("openai-responses");

    expect(claudeDecision).toBeDefined();
    expect(claudeDecision?.goal).toBe("mine_stone");
    expect(claudeDecision?.provider).toBe("anthropic-messages");

    // Check evidence entries
    const gptEvidence = h.evidenceLog.find((e) => e.citizenId === "gpt-a" && e.outcome === "decided");
    const claudeEvidence = h.evidenceLog.find((e) => e.citizenId === "claude-a" && e.outcome === "decided");

    expect(gptEvidence?.family).toBe("gpt");
    expect(gptEvidence?.decidedBy).toBe("openai-responses");

    expect(claudeEvidence?.family).toBe("claude");
    expect(claudeEvidence?.decidedBy).toBe("anthropic-messages");
  });

  it("5. Accurate distinction between simulated model responses and heuristic fallback (decidedBy: 'heuristic')", async () => {
    // When spend allowance is too small to reserve a cloud call, local heuristic fallback answers
    const h = createHarness({
      assignments: withHeuristicFallback,
      spendAllowanceUsd: 0.00005,
    });
    await h.init();

    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");

    // Zero paid requests sent because spend allowance prevented admissions
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);

    // Both citizens successfully decided via local heuristic fallback
    const decisions = h.decisions();
    expect(decisions).toHaveLength(2);
    expect(decisions.every((d) => d.provider === "heuristic")).toBe(true);

    // Registry evidence log records fallback and decidedBy: 'heuristic'
    const fallbackEvidence = h.registry.evidenceLog().filter((e) => e.outcome === "fallback");
    expect(fallbackEvidence).toHaveLength(2);
    expect(fallbackEvidence.map((e) => e.decidedBy)).toEqual(["heuristic", "heuristic"]);

    // The stored LLMDecisionMade provider agrees with registry evidence
    for (const d of decisions) {
      const match = fallbackEvidence.find((e) => e.citizenId === d.citizenId);
      expect(d.provider).toBe(match?.decidedBy);
    }
  });

  it("6. Restart with new run ID carries cumulative spend and request counts forward without resetting to zero", async () => {
    const tempDir = createTempDir("session-restart-");
    const sessionPath = join(tempDir, "sessions.json");
    const sessionStore = createJsonFileCitizenSessionStore(sessionPath);

    // RUN 1: Accumulate spend and requests
    const h1 = createHarness({
      runId: "rehearsal-run-001",
      ownerApprovalReference: "synthetic-approval-rehearsal-run-001",
      sessionStore,
      maxRequestsPerRun: 10,
    });
    await h1.init();

    h1.openaiTransport.setResponder(() => ({
      rawBody: openaiWire({
        usage: { input_tokens: 3000, output_tokens: 200 },
      }),
    }));
    h1.claudeTransport.setResponder(() => ({
      rawBody: claudeWire({
        usage: { input_tokens: 4000, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    }));

    await h1.tickBoth();

    const acct1 = h1.registry.accounting();
    expect(acct1.experiment.requestsUsed).toBe(2);
    expect(acct1.experiment.spendUsd).toBeGreaterThan(0);
    const initialSpend = acct1.experiment.spendUsd;
    await h1.stop();

    // RUN 2: Restart under a completely NEW run ID with same persistent session store
    const h2 = createHarness({
      runId: "rehearsal-run-002-restart",
      ownerApprovalReference: "synthetic-approval-rehearsal-run-002-restart",
      sessionStore: createJsonFileCitizenSessionStore(sessionPath),
      maxRequestsPerRun: 10,
    });
    await h2.init();

    const acct2 = h2.registry.accounting();

    // Invariant: Spend and request counts must NOT be silently reset to zero
    expect(acct2.experiment.requestsUsed).toBeGreaterThanOrEqual(2);
    expect(acct2.experiment.spendUsd).toBeGreaterThanOrEqual(initialSpend - 1e-12);
    expect(acct2.citizens["gpt-a"]!.estimatedSpendUsd).toBeGreaterThan(0);
    expect(acct2.citizens["claude-a"]!.estimatedSpendUsd).toBeGreaterThan(0);
  });

  it("7. Revocation while both citizens have pending requests immediately aborts and prevents subsequent paid dispatch", async () => {
    const h = createHarness({
      assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({
        ...a,
        maxRetries: 2,
        timeoutMs: 10_000,
      })),
    });
    await h.init();

    // Transports introduce a delay so both requests are concurrently in-flight
    h.openaiTransport.setResponder(() => ({
      delayMs: 300,
      rawBody: openaiWire(),
    }));
    h.claudeTransport.setResponder(() => ({
      delayMs: 300,
      rawBody: claudeWire(),
    }));

    // Initiate both ticks concurrently
    const tickWork = Promise.all([
      h.tickCitizenOnly("gpt-a"),
      h.tickCitizenOnly("claude-a"),
    ]);

    // Wait until both transports have received the in-flight requests
    await until(() => h.openaiTransport.calls.length === 1 && h.claudeTransport.calls.length === 1);

    // Operator revokes the gate while calls are in-flight
    h.gate.revoke("operator emergency shutdown drill");
    expect(h.gate.snapshot.revokedFor).toBe("operator emergency shutdown drill");

    await tickWork;
    await h.waitForPendingOps();

    // Verify exactly 1 initial call was received by each transport; no subsequent retries left
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);

    // Gate snapshot reports revocation
    expect(h.gate.snapshot.revokedFor).toBe("operator emergency shutdown drill");

    // Subsequent tick attempts are refused immediately at the gate
    await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);
  });

  it("8. Malformed response or unknown usage produces fail-closed evidence and stops unmeasured inference", async () => {
    const h = createHarness();
    await h.init();

    // OpenAI returns 200 OK with missing token usage (null usage)
    h.openaiTransport.setResponder(() => ({
      goal: "gather_food",
      usage: null,
    }));

    await h.tickCitizen("gpt-a");

    // Invariant: Admissions must close fail-closed
    const acct = h.registry.accounting().experiment;
    expect(acct.closedReason).toBeDefined();
    expect(acct.closedReason).toMatch(/usage|unverified/i);

    // Claude attempt is immediately blocked without calling upstream
    h.claudeTransport.setResponder(() => ({ goal: "explore" }));
    await h.tickCitizen("claude-a");
    expect(h.claudeTransport.calls).toHaveLength(0);
  });

  it("9. Clean shutdown gracefully drains pending operations and preserves persisted event records", async () => {
    const tempDir = createTempDir("shutdown-audit-");
    const dbPath = join(tempDir, "civ-audit.db");

    const h = createHarness({
      databasePath: dbPath,
    });
    await h.init();

    h.openaiTransport.setResponder(() => ({
      goal: "gather_wood",
      usage: { input_tokens: 150, output_tokens: 25 },
    }));
    h.claudeTransport.setResponder(() => ({
      goal: "mine_stone",
      usage: { input_tokens: 160, output_tokens: 28 },
    }));

    await h.tickBoth();

    // Verify decisions were stored
    const decisionsBefore = h.decisions();
    expect(decisionsBefore).toHaveLength(2);

    // Gracefully stop harness
    await h.stop();

    // Verify manager pendingOps is zero
    expect(h.manager.pendingOps()).toBe(0);

    // Reopen store from disk and verify all persisted events remain complete and uncorrupted
    const { CivilizationStore } = await import("@civ/agent-core");
    const auditStore = new CivilizationStore(dbPath);
    const events = auditStore.listAllEventsForObserver();
    expect(events.length).toBeGreaterThan(0);

    const decisionEvents = events.filter((e) => e.type === "LLMDecisionMade");
    expect(decisionEvents).toHaveLength(2);
    expect(decisionEvents.some((e) => e.citizenId === "gpt-a" && e.payload.goal === "gather_wood")).toBe(true);
    expect(decisionEvents.some((e) => e.citizenId === "claude-a" && e.payload.goal === "mine_stone")).toBe(true);

    auditStore.close();
  });
});
