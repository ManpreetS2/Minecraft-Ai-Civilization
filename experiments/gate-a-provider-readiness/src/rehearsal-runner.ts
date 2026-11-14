import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJsonFileCitizenSessionStore,
  type CitizenAssignment,
} from "../../../packages/cognition/src/routing/index.js";
import { createEvent } from "../../../packages/shared/src/index.js";
import { CivilizationStore } from "../../../packages/agent-core/src/index.js";
import {
  GateAOfflineHarness,
  DEFAULT_1V1_ASSIGNMENTS,
} from "./provider-harness.js";
import { resolveSourceProvenance } from "./runner.js";

export const OFFLINE_REHEARSAL_DISCLAIMER =
  "OFFLINE SIMULATED REHEARSAL: All activity uses mocked HTTP wire transports and synthetic observations. This rehearsal exercises cognition routing, agent manager, session persistence, and accounting boundaries offline. It does NOT represent real Paper Minecraft execution or live LLM provider inference.";

export function openaiWire(opts: { text?: string; usage?: Record<string, unknown> | null; model?: string; status?: string } = {}): string {
  const decision = JSON.stringify({ goal: "gather_food", priority: 0.7, reason: "rehearsal test", targetCitizenId: null, communication: null });
  const body: Record<string, unknown> = {
    id: "resp_rehearsal_001",
    object: "response",
    created_at: 1_790_000_000,
    status: opts.status ?? "completed",
    model: opts.model ?? "gpt-4o-mini-2024-07-18",
    output: [
      { type: "message", id: "msg_rehearsal_001", status: "completed", role: "assistant", content: [{ type: "output_text", text: opts.text ?? decision, annotations: [] }] },
    ],
    service_tier: "default",
  };
  if (opts.usage !== null) {
    body.usage = opts.usage ?? { input_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens: 35, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 155 };
  }
  return JSON.stringify(body);
}

export function claudeWire(opts: { text?: string; usage?: Record<string, unknown> | null; model?: string; stopReason?: string } = {}): string {
  const decision = JSON.stringify({ goal: "mine_stone", priority: 0.7, reason: "rehearsal test", targetCitizenId: null, communication: null });
  const body: Record<string, unknown> = {
    id: "msg_rehearsal_001",
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-haiku-5-5",
    content: [{ type: "text", text: opts.text ?? decision }],
    stop_reason: opts.stopReason ?? "end_turn",
    stop_sequence: null,
  };
  if (opts.usage !== null) {
    body.usage = opts.usage ?? { input_tokens: 110, output_tokens: 28, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  }
  return JSON.stringify(body);
}

export async function until(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export type PhaseReceipt = {
  phase: number;
  id: string;
  name: string;
  status: "PASS" | "FAIL";
  details: string;
  receipts: Record<string, unknown>;
};

export type RehearsalReceipt = {
  rehearsalId: string;
  sourceSha: string;
  provenance: string;
  dirty: boolean;
  environment: "offline-simulated";
  mode: "offline-simulated";
  syntheticFixtures: true;
  disclaimer: string;
  timestamp: string;
  status: "PASS" | "FAIL";
  phases: PhaseReceipt[];
  summary: {
    totalPhases: number;
    passed: number;
    failed: number;
    totalPaidRequestsSent: number;
    totalSpendUsd: number;
    actualPaidRequestsSent: number;
    actualPaidSpendUsd: number;
    simulatedRequestsExecuted: number;
    simulatedSpendUsd: number;
  };
};

export async function runTwoCitizenOfflineRehearsal(): Promise<RehearsalReceipt> {
  const rehearsalId = `rehearsal-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const timestamp = new Date().toISOString();
  const phases: PhaseReceipt[] = [];
  const tempDirs: string[] = [];

  const cleanupDir = (dir: string) => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  let totalPaidCalls = 0;
  let totalSpendUsd = 0;

  // Phase 1: Concurrent Decisions
  {
    const h = new GateAOfflineHarness();
    try {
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

      await Promise.all([
        h.tickCitizenOnly("gpt-a"),
        h.tickCitizenOnly("claude-a"),
      ]);
      await h.waitForPendingOps();

      const gptCalls = h.openaiTransport.calls.length;
      const claudeCalls = h.claudeTransport.calls.length;
      totalPaidCalls += gptCalls + claudeCalls;

      const gptRuntime = h.getCitizenRuntime("gpt-a");
      const claudeRuntime = h.getCitizenRuntime("claude-a");
      const pass =
        gptCalls === 1 &&
        claudeCalls === 1 &&
        gptRuntime?.pendingLlm?.goal === "craft_tools" &&
        claudeRuntime?.pendingLlm?.goal === "explore";

      phases.push({
        phase: 1,
        id: "REHEARSAL-01",
        name: "concurrent_decisions",
        status: pass ? "PASS" : "FAIL",
        details: "Exercised parallel tick dispatch and concurrent adapter requests with zero deadlocks.",
        receipts: {
          transport: "simulated_mock",
          gptGoal: gptRuntime?.pendingLlm?.goal,
          claudeGoal: claudeRuntime?.pendingLlm?.goal,
          openaiCalls: gptCalls,
          claudeCalls: claudeCalls,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 2: Isolated Prompt Contexts & Memories
  {
    const h = new GateAOfflineHarness();
    try {
      await h.init();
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

      const gptEvent = createEvent("TaskCompleted", { summary: gptSecret, visibility: { class: "actor_private" } }, "gpt-a");
      h.store.appendEvent(gptEvent);
      h.store.addMemory(
        { id: "m-gpt-1", citizenId: "gpt-a", kind: "episodic", content: gptSecret, importance: 1, createdAt: new Date().toISOString() },
        { sourceEventId: gptEvent.id },
      );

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

      const gptPrompt = JSON.stringify(h.openaiTransport.calls[0]!.body);
      const claudePrompt = JSON.stringify(h.claudeTransport.calls[0]!.body);
      totalPaidCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      const pass =
        gptPrompt.includes("oak_log") &&
        gptPrompt.includes(gptSecret) &&
        !gptPrompt.includes("cobblestone") &&
        !gptPrompt.includes(claudeSecret) &&
        claudePrompt.includes("cobblestone") &&
        claudePrompt.includes(claudeSecret) &&
        !claudePrompt.includes("oak_log") &&
        !claudePrompt.includes(gptSecret);

      phases.push({
        phase: 2,
        id: "REHEARSAL-02",
        name: "prompt_and_memory_isolation",
        status: pass ? "PASS" : "FAIL",
        details: "Verified strict bidirectional boundary on prompts, inventories, and episodic memories.",
        receipts: {
          transport: "simulated_mock",
          gptPromptContainsGptSecret: gptPrompt.includes(gptSecret),
          gptPromptContainsClaudeSecret: gptPrompt.includes(claudeSecret),
          claudePromptContainsClaudeSecret: claudePrompt.includes(claudeSecret),
          claudePromptContainsGptSecret: claudePrompt.includes(gptSecret),
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 3: Distinct Provider Routing & Credentials
  {
    const h = new GateAOfflineHarness();
    try {
      await h.init();
      h.openaiTransport.setResponder(() => ({ goal: "craft_tools" }));
      h.claudeTransport.setResponder(() => ({ goal: "build_shelter" }));

      await h.tickCitizen("gpt-a");
      await h.tickCitizen("claude-a");

      const openAiCall = h.openaiTransport.calls[0]!;
      const claudeCall = h.claudeTransport.calls[0]!;
      totalPaidCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      const pass =
        openAiCall.url.includes("api.openai.com/v1/responses") &&
        openAiCall.apiKey === "sk-proj-offline-openai-synthetic-key" &&
        claudeCall.url.includes("api.anthropic.com/v1/messages") &&
        claudeCall.apiKey === "sk-ant-api03-offline-claude-synthetic-key";

      phases.push({
        phase: 3,
        id: "REHEARSAL-03",
        name: "provider_routing_and_credentials",
        status: pass ? "PASS" : "FAIL",
        details: "Verified OpenAI and Anthropic dispatches use distinct endpoints, protocols, and credentials over simulated mock transport.",
        receipts: {
          transport: "simulated_mock",
          openAiEndpoint: openAiCall.url,
          openAiKeyPrefix: openAiCall.apiKey.slice(0, 7),
          claudeEndpoint: claudeCall.url,
          claudeKeyPrefix: claudeCall.apiKey.slice(0, 11),
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 4: Persisted Decisions Attributed to Correct Citizen
  {
    const h = new GateAOfflineHarness();
    try {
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
      const gptEvidence = h.evidenceLog.find((e) => e.citizenId === "gpt-a" && e.outcome === "decided");
      const claudeEvidence = h.evidenceLog.find((e) => e.citizenId === "claude-a" && e.outcome === "decided");
      totalPaidCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      const pass =
        gptDecision?.goal === "gather_wood" &&
        gptDecision?.provider === "openai-responses" &&
        claudeDecision?.goal === "mine_stone" &&
        claudeDecision?.provider === "anthropic-messages" &&
        gptEvidence?.family === "gpt" &&
        gptEvidence?.decidedBy === "openai-responses" &&
        claudeEvidence?.family === "claude" &&
        claudeEvidence?.decidedBy === "anthropic-messages";

      phases.push({
        phase: 4,
        id: "REHEARSAL-04",
        name: "persistence_attribution_provenance",
        status: pass ? "PASS" : "FAIL",
        details: "Verified store events and registry audit logs attribute decisions to correct citizen and provider.",
        receipts: {
          transport: "simulated_mock",
          gptDecision: gptDecision,
          claudeDecision: claudeDecision,
          gptEvidenceDecidedBy: gptEvidence?.decidedBy,
          claudeEvidenceDecidedBy: claudeEvidence?.decidedBy,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 5: Accurate Distinction of Heuristic Fallback
  {
    const withHeuristicFallback: readonly CitizenAssignment[] = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({
      ...a,
      fallback: { kind: "heuristic" as const },
    }));

    const h = new GateAOfflineHarness({
      assignments: withHeuristicFallback,
      spendAllowanceUsd: 0.00005,
    });
    try {
      await h.init();
      await h.tickCitizen("gpt-a");
      await h.tickCitizen("claude-a");

      const decisions = h.decisions();
      const fallbackEvidence = h.registry.evidenceLog().filter((e) => e.outcome === "fallback");
      const pass =
        h.openaiTransport.calls.length === 0 &&
        h.claudeTransport.calls.length === 0 &&
        decisions.length === 2 &&
        decisions.every((d) => d.provider === "heuristic") &&
        fallbackEvidence.length === 2 &&
        fallbackEvidence.every((e) => e.decidedBy === "heuristic");

      phases.push({
        phase: 5,
        id: "REHEARSAL-05",
        name: "heuristic_fallback_distinction",
        status: pass ? "PASS" : "FAIL",
        details: "Verified heuristic fallback decisions are attributed to 'heuristic' and never to a paid provider.",
        receipts: {
          transport: "simulated_mock",
          paidCallsSent: h.openaiTransport.calls.length + h.claudeTransport.calls.length,
          decisionProviders: decisions.map((d) => ({ citizen: d.citizenId, provider: d.provider })),
          evidenceDecidedBy: fallbackEvidence.map((e) => ({ citizen: e.citizenId, decidedBy: e.decidedBy })),
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 6: Multi-run Durable Budget & Request Persistence Across Restart
  {
    const dir = mkdtempSync(join(tmpdir(), "rehearsal-restart-"));
    tempDirs.push(dir);
    const sessionPath = join(dir, "sessions.json");
    const sessionStore = createJsonFileCitizenSessionStore(sessionPath);

    try {
      // Run 1
      const h1 = new GateAOfflineHarness({
        runId: "rehearsal-run-001",
        ownerApprovalReference: "synthetic-approval-rehearsal-run-001",
        sessionStore,
        maxRequestsPerRun: 10,
      });
      await h1.init();
      h1.openaiTransport.setResponder(() => ({
        rawBody: openaiWire({ usage: { input_tokens: 3000, output_tokens: 200 } }),
      }));
      h1.claudeTransport.setResponder(() => ({
        rawBody: claudeWire({ usage: { input_tokens: 4000, output_tokens: 300 } }),
      }));
      await h1.tickBoth();
      const acct1 = h1.registry.accounting();
      totalPaidCalls += h1.openaiTransport.calls.length + h1.claudeTransport.calls.length;
      totalSpendUsd += acct1.experiment.spendUsd;
      await h1.stop();

      // Run 2 (Restart with different runId)
      const h2 = new GateAOfflineHarness({
        runId: "rehearsal-run-002-restart",
        ownerApprovalReference: "synthetic-approval-rehearsal-run-002-restart",
        sessionStore: createJsonFileCitizenSessionStore(sessionPath),
        maxRequestsPerRun: 10,
      });
      await h2.init();
      const acct2 = h2.registry.accounting();

      const pass =
        acct2.experiment.requestsUsed >= 2 &&
        acct2.experiment.spendUsd >= acct1.experiment.spendUsd - 1e-12 &&
        (acct2.citizens["gpt-a"]?.estimatedSpendUsd ?? 0) > 0 &&
        (acct2.citizens["claude-a"]?.estimatedSpendUsd ?? 0) > 0;

      phases.push({
        phase: 6,
        id: "REHEARSAL-06",
        name: "restart_budget_persistence",
        status: pass ? "PASS" : "FAIL",
        details: "Verified restarting under a new run ID does NOT reset cumulative spend or request counts.",
        receipts: {
          transport: "simulated_mock",
          run1SpendUsd: acct1.experiment.spendUsd,
          run1Requests: acct1.experiment.requestsUsed,
          run2SpendUsd: acct2.experiment.spendUsd,
          run2Requests: acct2.experiment.requestsUsed,
        },
      });
      await h2.stop().catch(() => undefined);
    } finally {
      cleanupDir(dir);
    }
  }

  // Phase 7: Revocation While Both Citizens Have Pending Requests
  {
    const h = new GateAOfflineHarness({
      assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({
        ...a,
        maxRetries: 2,
        timeoutMs: 10_000,
      })),
    });
    try {
      await h.init();
      h.openaiTransport.setResponder(() => ({ delayMs: 300, rawBody: openaiWire() }));
      h.claudeTransport.setResponder(() => ({ delayMs: 300, rawBody: claudeWire() }));

      const tickWork = Promise.all([
        h.tickCitizenOnly("gpt-a"),
        h.tickCitizenOnly("claude-a"),
      ]);

      await until(() => h.openaiTransport.calls.length === 1 && h.claudeTransport.calls.length === 1);
      h.gate.revoke("operator emergency shutdown drill");

      await tickWork;
      await h.waitForPendingOps();

      const gptCalls = h.openaiTransport.calls.length;
      const claudeCalls = h.claudeTransport.calls.length;
      totalPaidCalls += gptCalls + claudeCalls;

      // Further tick
      await h.tickBoth();

      const pass =
        gptCalls === 1 &&
        claudeCalls === 1 &&
        h.gate.snapshot.revokedFor === "operator emergency shutdown drill" &&
        h.openaiTransport.calls.length === 1 &&
        h.claudeTransport.calls.length === 1;

      phases.push({
        phase: 7,
        id: "REHEARSAL-07",
        name: "emergency_revocation_drill",
        status: pass ? "PASS" : "FAIL",
        details: "Verified gate.revoke() aborts in-flight requests and halts all subsequent paid dispatch.",
        receipts: {
          transport: "simulated_mock",
          revocationReason: h.gate.snapshot.revokedFor,
          postRevocationOpenAiCalls: h.openaiTransport.calls.length,
          postRevocationClaudeCalls: h.claudeTransport.calls.length,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 8: Malformed Response or Unknown Usage
  {
    const h = new GateAOfflineHarness();
    try {
      await h.init();
      h.openaiTransport.setResponder(() => ({ goal: "gather_food", usage: null }));

      await h.tickCitizen("gpt-a");

      const closedReason = h.registry.accounting().experiment.closedReason;

      h.claudeTransport.setResponder(() => ({ goal: "explore" }));
      await h.tickCitizen("claude-a");
      const claudeCalls = h.claudeTransport.calls.length;

      const pass =
        typeof closedReason === "string" &&
        /usage|unverified/i.test(closedReason) &&
        claudeCalls === 0;

      phases.push({
        phase: 8,
        id: "REHEARSAL-08",
        name: "fail_closed_unknown_usage",
        status: pass ? "PASS" : "FAIL",
        details: "Verified missing/null token usage closes admissions and prevents unmeasured inference.",
        receipts: {
          transport: "simulated_mock",
          closedReason,
          claudeCallsAfterClosure: claudeCalls,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 9: Graceful Shutdown & Store Preservation
  {
    const dir = mkdtempSync(join(tmpdir(), "rehearsal-shutdown-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "rehearsal-audit.db");

    try {
      const h = new GateAOfflineHarness({ databasePath: dbPath });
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
      totalPaidCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      await h.stop();

      const auditStore = new CivilizationStore(dbPath);
      const events = auditStore.listAllEventsForObserver();
      const decisions = events.filter((e) => e.type === "LLMDecisionMade");
      auditStore.close();

      const pass =
        h.manager.pendingOps() === 0 &&
        decisions.length === 2 &&
        decisions.some((e) => e.citizenId === "gpt-a" && e.payload.goal === "gather_wood") &&
        decisions.some((e) => e.citizenId === "claude-a" && e.payload.goal === "mine_stone");

      phases.push({
        phase: 9,
        id: "REHEARSAL-09",
        name: "graceful_shutdown_integrity",
        status: pass ? "PASS" : "FAIL",
        details: "Verified graceful stop drains pending ops and preserves complete persisted event records on disk.",
        receipts: {
          transport: "simulated_mock",
          finalPendingOps: h.manager.pendingOps(),
          persistedDecisionsCount: decisions.length,
          persistedEventsTotal: events.length,
        },
      });
    } finally {
      cleanupDir(dir);
    }
  }

  const passedCount = phases.filter((p) => p.status === "PASS").length;
  const failedCount = phases.filter((p) => p.status === "FAIL").length;
  const overallStatus = failedCount === 0 ? "PASS" : "FAIL";

  const prov = resolveSourceProvenance();

  return {
    rehearsalId,
    sourceSha: prov.sourceSha,
    provenance: prov.provenance,
    dirty: prov.dirty,
    environment: "offline-simulated",
    mode: "offline-simulated",
    syntheticFixtures: true,
    disclaimer: OFFLINE_REHEARSAL_DISCLAIMER,
    timestamp,
    status: overallStatus,
    phases,
    summary: {
      totalPhases: phases.length,
      passed: passedCount,
      failed: failedCount,
      totalPaidRequestsSent: 0,
      totalSpendUsd: 0,
      actualPaidRequestsSent: 0,
      actualPaidSpendUsd: 0,
      simulatedRequestsExecuted: totalPaidCalls,
      simulatedSpendUsd: totalSpendUsd,
    },
  };
}
