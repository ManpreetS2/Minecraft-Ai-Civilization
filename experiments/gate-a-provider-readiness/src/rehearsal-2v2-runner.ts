/**
 * Four-Citizen (2v2) Deterministic Offline Rehearsal Runner (Mission 4).
 * Exercises 2 GPT-family + 2 Claude-family citizens simultaneously across real provider
 * registry, agent manager, sqlite event store, and JSON file session persistence using
 * simulated wire transports only. Zero network, zero paid inference.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJsonFileCitizenSessionStore,
  OFFLINE_2V2_ASSIGNMENTS,
  type CitizenAssignment,
} from "@civ/cognition/routing";
import { CivilizationStore } from "@civ/agent-core";
import { createEvent } from "@civ/shared";
import {
  GateAOfflineHarness,
} from "./provider-harness.js";
import { resolveSourceProvenance } from "./runner.js";
import {
  openaiWire,
  claudeWire,
  until,
  type PhaseReceipt,
  type RehearsalReceipt,
} from "./rehearsal-runner.js";

export const OFFLINE_2V2_REHEARSAL_DISCLAIMER =
  "OFFLINE SIMULATED 2V2 REHEARSAL: All activity uses mocked HTTP wire transports and synthetic observations across 4 independent citizens (2 GPT + 2 Claude). Exercises multi-citizen concurrency, isolation, distinct routing, shared safety ceilings, crash/restart reconciliation, emergency revocation, and honest heuristic attribution offline. Does NOT represent real Paper Minecraft execution or live LLM provider inference.";

export async function runFourCitizenOfflineRehearsal(): Promise<RehearsalReceipt> {
  const rehearsalId = `rehearsal-2v2-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const timestamp = new Date().toISOString();
  const phases: PhaseReceipt[] = [];
  const tempDirs: string[] = [];

  const cleanupDir = (dir: string) => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  };

  let totalSimulatedCalls = 0;
  let totalSimulatedSpendUsd = 0;

  // Phase 1: Concurrent Decisions Across 4 Citizens (2 GPT + 2 Claude)
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS,
      maxConcurrency: 4,
    });
    try {
      await h.init();
      h.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b")) {
          return { goal: "gather_wood" };
        }
        return { goal: "craft_tools" };
      });
      h.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("Claude_B") || bodyStr.includes("claude-b")) {
          return { goal: "build_shelter" };
        }
        return { goal: "explore" };
      });

      await Promise.all([
        h.tickCitizen("gpt-a"),
        h.tickCitizen("gpt-b"),
        h.tickCitizen("claude-a"),
        h.tickCitizen("claude-b"),
      ]);

      const gptACall = h.getCitizenRuntime("gpt-a");
      const gptBCall = h.getCitizenRuntime("gpt-b");
      const claudeACall = h.getCitizenRuntime("claude-a");
      const claudeBCall = h.getCitizenRuntime("claude-b");

      const openaiCalls = h.openaiTransport.calls.length;
      const claudeCalls = h.claudeTransport.calls.length;
      totalSimulatedCalls += openaiCalls + claudeCalls;

      const pass =
        openaiCalls === 2 &&
        claudeCalls === 2 &&
        gptACall?.pendingLlm?.goal === "craft_tools" &&
        gptBCall?.pendingLlm?.goal === "gather_wood" &&
        claudeACall?.pendingLlm?.goal === "explore" &&
        claudeBCall?.pendingLlm?.goal === "build_shelter";

      phases.push({
        phase: 1,
        id: "REHEARSAL-4C-01",
        name: "concurrent_decisions_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Exercised parallel tick dispatch and concurrent adapter requests for 4 citizens (2 GPT + 2 Claude) with zero deadlocks under shared concurrency limit.",
        receipts: {
          transport: "simulated_mock",
          goals: {
            "gpt-a": gptACall?.pendingLlm?.goal,
            "gpt-b": gptBCall?.pendingLlm?.goal,
            "claude-a": claudeACall?.pendingLlm?.goal,
            "claude-b": claudeBCall?.pendingLlm?.goal,
          },
          openaiCalls,
          claudeCalls,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 2: Private Memories and Isolation Across All 4 Citizens
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS,
    });
    try {
      await h.init();

      h.setObservation("gpt-a", {
        inventory: [{ name: "oak_log", count: 7 }],
        health: 20,
        food: 15,
      });
      h.setObservation("gpt-b", {
        inventory: [{ name: "iron_ingot", count: 12 }],
        health: 18,
        food: 14,
      });
      h.setObservation("claude-a", {
        inventory: [{ name: "cobblestone", count: 24 }],
        health: 14,
        food: 9,
      });
      h.setObservation("claude-b", {
        inventory: [{ name: "gold_nugget", count: 32 }],
        health: 16,
        food: 12,
      });

      const secretGptA = "COORDINATES_VAULT_GPT_A_X100_Z200";
      const secretGptB = "COORDINATES_VAULT_GPT_B_X300_Z400";
      const secretClaudeA = "SECRET_SAFEHOUSE_CLAUDE_A_X999_Z888";
      const secretClaudeB = "SECRET_SAFEHOUSE_CLAUDE_B_X777_Z666";

      const now = new Date().toISOString();

      const evGptA = createEvent("TaskCompleted", { summary: secretGptA, visibility: { class: "actor_private" } }, "gpt-a");
      h.store.appendEvent(evGptA);
      h.store.addMemory({ id: "m-gpt-a", citizenId: "gpt-a", kind: "episodic", content: secretGptA, importance: 1, createdAt: now }, { sourceEventId: evGptA.id });

      const evGptB = createEvent("TaskCompleted", { summary: secretGptB, visibility: { class: "actor_private" } }, "gpt-b");
      h.store.appendEvent(evGptB);
      h.store.addMemory({ id: "m-gpt-b", citizenId: "gpt-b", kind: "episodic", content: secretGptB, importance: 1, createdAt: now }, { sourceEventId: evGptB.id });

      const evClaudeA = createEvent("TaskCompleted", { summary: secretClaudeA, visibility: { class: "actor_private" } }, "claude-a");
      h.store.appendEvent(evClaudeA);
      h.store.addMemory({ id: "m-claude-a", citizenId: "claude-a", kind: "episodic", content: secretClaudeA, importance: 1, createdAt: now }, { sourceEventId: evClaudeA.id });

      const evClaudeB = createEvent("TaskCompleted", { summary: secretClaudeB, visibility: { class: "actor_private" } }, "claude-b");
      h.store.appendEvent(evClaudeB);
      h.store.addMemory({ id: "m-claude-b", citizenId: "claude-b", kind: "episodic", content: secretClaudeB, importance: 1, createdAt: now }, { sourceEventId: evClaudeB.id });

      let gptAPrompt = "";
      let gptBPrompt = "";
      let claudeAPrompt = "";
      let claudeBPrompt = "";

      h.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b")) {
          gptBPrompt = bodyStr;
          return { goal: "explore", rawBody: openaiWire({ model: "gpt-4.1-mini" }) };
        } else {
          gptAPrompt = bodyStr;
          return { goal: "explore", rawBody: openaiWire({ model: "gpt-4o-mini" }) };
        }
      });
      h.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("Claude_B") || bodyStr.includes("claude-b")) {
          claudeBPrompt = bodyStr;
          return { goal: "explore", rawBody: claudeWire({ model: "claude-sonnet-5-5" }) };
        } else {
          claudeAPrompt = bodyStr;
          return { goal: "explore", rawBody: claudeWire({ model: "claude-haiku-5-5" }) };
        }
      });

      await h.tickCitizen("gpt-a");
      await h.tickCitizen("gpt-b");
      await h.tickCitizen("claude-a");
      await h.tickCitizen("claude-b");

      totalSimulatedCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      const gptAIsolated =
        gptAPrompt.includes("oak_log") &&
        gptAPrompt.includes(secretGptA) &&
        !gptAPrompt.includes("iron_ingot") &&
        !gptAPrompt.includes(secretGptB) &&
        !gptAPrompt.includes("cobblestone") &&
        !gptAPrompt.includes(secretClaudeA) &&
        !gptAPrompt.includes("gold_nugget") &&
        !gptAPrompt.includes(secretClaudeB);

      const gptBIsolated =
        gptBPrompt.includes("iron_ingot") &&
        gptBPrompt.includes(secretGptB) &&
        !gptBPrompt.includes("oak_log") &&
        !gptBPrompt.includes(secretGptA) &&
        !gptBPrompt.includes("cobblestone") &&
        !gptBPrompt.includes(secretClaudeA) &&
        !gptBPrompt.includes("gold_nugget") &&
        !gptBPrompt.includes(secretClaudeB);

      const claudeAIsolated =
        claudeAPrompt.includes("cobblestone") &&
        claudeAPrompt.includes(secretClaudeA) &&
        !claudeAPrompt.includes("oak_log") &&
        !claudeAPrompt.includes(secretGptA) &&
        !claudeAPrompt.includes("iron_ingot") &&
        !claudeAPrompt.includes(secretGptB) &&
        !claudeAPrompt.includes("gold_nugget") &&
        !claudeAPrompt.includes(secretClaudeB);

      const claudeBIsolated =
        claudeBPrompt.includes("gold_nugget") &&
        claudeBPrompt.includes(secretClaudeB) &&
        !claudeBPrompt.includes("oak_log") &&
        !claudeBPrompt.includes(secretGptA) &&
        !claudeBPrompt.includes("iron_ingot") &&
        !claudeBPrompt.includes(secretGptB) &&
        !claudeBPrompt.includes("cobblestone") &&
        !claudeBPrompt.includes(secretClaudeA);

      const pass = gptAIsolated && gptBIsolated && claudeAIsolated && claudeBIsolated;

      phases.push({
        phase: 2,
        id: "REHEARSAL-4C-02",
        name: "prompt_and_memory_isolation_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified strict 4-way isolation: private memories and observations never leak across any of the 4 citizens.",
        receipts: {
          transport: "simulated_mock",
          gptAIsolated,
          gptBIsolated,
          claudeAIsolated,
          claudeBIsolated,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 3: 4-Way Distinct Provider Routing & Credentials
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS,
    });
    try {
      await h.init();
      h.openaiTransport.setResponder(() => ({ goal: "explore" }));
      h.claudeTransport.setResponder(() => ({ goal: "explore" }));

      await h.tickCitizen("gpt-a");
      await h.tickCitizen("gpt-b");
      await h.tickCitizen("claude-a");
      await h.tickCitizen("claude-b");

      const openAiCalls = h.openaiTransport.calls;
      const claudeCalls = h.claudeTransport.calls;
      totalSimulatedCalls += openAiCalls.length + claudeCalls.length;

      const gptACall = openAiCalls.find((c) => JSON.stringify(c.body).includes("GPT_A") || JSON.stringify(c.body).includes("gpt-a"));
      const gptBCall = openAiCalls.find((c) => JSON.stringify(c.body).includes("GPT_B") || JSON.stringify(c.body).includes("gpt-b"));
      const claudeACall = claudeCalls.find((c) => JSON.stringify(c.body).includes("Claude_A") || JSON.stringify(c.body).includes("claude-a"));
      const claudeBCall = claudeCalls.find((c) => JSON.stringify(c.body).includes("Claude_B") || JSON.stringify(c.body).includes("claude-b"));

      const keys = [gptACall?.apiKey, gptBCall?.apiKey, claudeACall?.apiKey, claudeBCall?.apiKey];
      const uniqueKeys = new Set(keys.filter(Boolean));

      const pass =
        openAiCalls.length === 2 &&
        claudeCalls.length === 2 &&
        uniqueKeys.size === 4 &&
        gptACall?.url.includes("api.openai.com/v1/responses") &&
        gptBCall?.url.includes("api.openai.com/v1/responses") &&
        claudeACall?.url.includes("api.anthropic.com/v1/messages") &&
        claudeBCall?.url.includes("api.anthropic.com/v1/messages");

      phases.push({
        phase: 3,
        id: "REHEARSAL-4C-03",
        name: "provider_routing_and_credentials_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified OpenAI and Anthropic dispatches route to distinct endpoints with 4 separate format-valid synthetic keys.",
        receipts: {
          transport: "simulated_mock",
          gptAEndpoint: gptACall?.url,
          gptBEndpoint: gptBCall?.url,
          claudeAEndpoint: claudeACall?.url,
          claudeBEndpoint: claudeBCall?.url,
          distinctKeyCount: uniqueKeys.size,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 4: Multi-Citizen Event Persistence & Attribution Across 4 Citizens
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS,
    });
    try {
      await h.init();
      h.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b")) {
          return { goal: "gather_wood", priority: 0.8, reason: "wood needed" };
        }
        return { goal: "craft_tools", priority: 0.9, reason: "tools needed" };
      });
      h.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.includes("Claude_B") || bodyStr.includes("claude-b")) {
          return { goal: "build_shelter", priority: 0.7, reason: "night coming" };
        }
        return { goal: "mine_stone", priority: 0.6, reason: "stone needed" };
      });

      await h.tickCitizen("gpt-a");
      await h.tickCitizen("gpt-b");
      await h.tickCitizen("claude-a");
      await h.tickCitizen("claude-b");

      totalSimulatedCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      const decisions = h.decisions();
      const gptADecision = decisions.find((d) => d.citizenId === "gpt-a");
      const gptBDecision = decisions.find((d) => d.citizenId === "gpt-b");
      const claudeADecision = decisions.find((d) => d.citizenId === "claude-a");
      const claudeBDecision = decisions.find((d) => d.citizenId === "claude-b");

      const evidence = h.evidenceLog.filter((e) => e.outcome === "decided");

      const pass =
        decisions.length === 4 &&
        gptADecision?.provider === "openai-responses" &&
        gptBDecision?.provider === "openai-responses" &&
        claudeADecision?.provider === "anthropic-messages" &&
        claudeBDecision?.provider === "anthropic-messages" &&
        evidence.length === 4 &&
        evidence.every((e) => (e.family === "gpt" && e.decidedBy === "openai-responses") || (e.family === "claude" && e.decidedBy === "anthropic-messages"));

      phases.push({
        phase: 4,
        id: "REHEARSAL-4C-04",
        name: "persistence_attribution_provenance_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified store events and decision evidence log attribute each decision to the exact citizen, family, and provider.",
        receipts: {
          transport: "simulated_mock",
          persistedDecisionsCount: decisions.length,
          evidenceCount: evidence.length,
          attributions: decisions.map((d) => ({ citizenId: d.citizenId, provider: d.provider, goal: d.goal })),
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 5: Accurate Attribution of Heuristic Fallback Across 4 Citizens
  {
    const withHeuristicFallback: readonly CitizenAssignment[] = OFFLINE_2V2_ASSIGNMENTS.map((a) => ({
      ...a,
      fallback: { kind: "heuristic" as const },
    }));

    const h = new GateAOfflineHarness({
      assignments: withHeuristicFallback,
      spendAllowanceUsd: 0.00001, // below reservation hold minimum
    });
    try {
      await h.init();
      await h.tickCitizen("gpt-a");
      await h.tickCitizen("gpt-b");
      await h.tickCitizen("claude-a");
      await h.tickCitizen("claude-b");

      const decisions = h.decisions();
      const fallbackEvidence = h.registry.evidenceLog().filter((e) => e.outcome === "fallback");
      const pass =
        h.openaiTransport.calls.length === 0 &&
        h.claudeTransport.calls.length === 0 &&
        decisions.length === 4 &&
        decisions.every((d) => d.provider === "heuristic") &&
        fallbackEvidence.length === 4 &&
        fallbackEvidence.every((e) => e.decidedBy === "heuristic");

      phases.push({
        phase: 5,
        id: "REHEARSAL-4C-05",
        name: "heuristic_fallback_distinction_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified heuristic fallback decisions across all 4 citizens are attributed to 'heuristic' and never to a paid provider.",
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

  // Phase 6: Multi-Citizen Crash & Restart Reconciliation Across 4 Citizens
  {
    const dir = mkdtempSync(join(tmpdir(), "rehearsal-4c-restart-"));
    tempDirs.push(dir);
    const sessionPath = join(dir, "sessions-4c.json");
    const sessionStore = createJsonFileCitizenSessionStore(sessionPath);

    try {
      // Run 1: 4 citizens spend
      const h1 = new GateAOfflineHarness({
        runId: "rehearsal-4c-run-001",
        ownerApprovalReference: "synthetic-approval-rehearsal-4c-run-001",
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        sessionStore,
        maxRequestsPerRun: 20,
      });
      await h1.init();
      h1.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("gpt-4.1-mini") || bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b") ? "gpt-4.1-mini" : "gpt-4o-mini";
        return { rawBody: openaiWire({ model, usage: { input_tokens: 1000, output_tokens: 100 } }) };
      });
      h1.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("claude-sonnet-5-5") || bodyStr.includes("Claude_B") || bodyStr.includes("claude-b") ? "claude-sonnet-5-5" : "claude-haiku-5-5";
        return { rawBody: claudeWire({ model, usage: { input_tokens: 1200, output_tokens: 120 } }) };
      });

      await h1.tickCitizen("gpt-a");
      await h1.tickCitizen("gpt-b");
      await h1.tickCitizen("claude-a");
      await h1.tickCitizen("claude-b");

      const acct1 = h1.registry.accounting();
      totalSimulatedCalls += h1.openaiTransport.calls.length + h1.claudeTransport.calls.length;
      totalSimulatedSpendUsd += acct1.experiment.spendUsd;
      await h1.stop();

      // Run 2: Restart under a new runId
      const h2 = new GateAOfflineHarness({
        runId: "rehearsal-4c-run-002-restart",
        ownerApprovalReference: "synthetic-approval-rehearsal-4c-run-002-restart",
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        sessionStore: createJsonFileCitizenSessionStore(sessionPath),
        maxRequestsPerRun: 20,
      });
      await h2.init();
      const acct2 = h2.registry.accounting();

      const all4Preserved =
        acct2.citizens["gpt-a"]?.requests === 1 &&
        acct2.citizens["gpt-b"]?.requests === 1 &&
        acct2.citizens["claude-a"]?.requests === 1 &&
        acct2.citizens["claude-b"]?.requests === 1;

      const envelopeReconciled =
        acct2.experiment.requestsUsed >= 4 &&
        acct2.experiment.spendUsd >= acct1.experiment.spendUsd - 1e-12;

      // Tamper negative control: dropping one citizen record from file causes startup refusal
      const rawStore = JSON.parse(readFileSync(sessionPath, "utf8"));
      delete rawStore["gpt-b"];
      const tamperedPath = join(dir, "tampered-sessions.json");
      writeFileSync(tamperedPath, JSON.stringify(rawStore));
      // Preserve valid authorization history so the negative control isolates the missing citizen account.
      writeFileSync(`${tamperedPath}.approvals.json`, readFileSync(`${sessionPath}.approvals.json`), { mode: 0o600 });

      let tamperRefused = false;
      try {
        const hTampered = new GateAOfflineHarness({
          runId: "rehearsal-4c-tamper-check",
          ownerApprovalReference: "synthetic-approval-rehearsal-4c-tamper-check",
          assignments: OFFLINE_2V2_ASSIGNMENTS,
          sessionStore: createJsonFileCitizenSessionStore(tamperedPath),
        });
        await hTampered.init();
        await hTampered.stop();
      } catch {
        tamperRefused = true;
      }

      const pass = all4Preserved && envelopeReconciled && tamperRefused;

      phases.push({
        phase: 6,
        id: "REHEARSAL-4C-06",
        name: "restart_budget_persistence_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified restarting under a new run ID carries all 4 citizen records and envelope totals without reset, and dropping any citizen record refuses startup.",
        receipts: {
          transport: "simulated_mock",
          run1SpendUsd: acct1.experiment.spendUsd,
          run2SpendUsd: acct2.experiment.spendUsd,
          citizenRequests: {
            "gpt-a": acct2.citizens["gpt-a"]?.requests,
            "gpt-b": acct2.citizens["gpt-b"]?.requests,
            "claude-a": acct2.citizens["claude-a"]?.requests,
            "claude-b": acct2.citizens["claude-b"]?.requests,
          },
          tamperRefused,
        },
      });
      await h2.stop().catch(() => undefined);
    } finally {
      cleanupDir(dir);
    }
  }

  // Phase 7: Emergency Revocation Drill During 4-Way Pending In-Flight Requests
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS.map((a) => ({
        ...a,
        maxRetries: 2,
        timeoutMs: 10_000,
      })),
    });
    try {
      await h.init();
      h.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("gpt-4.1-mini") || bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b") ? "gpt-4.1-mini" : "gpt-4o-mini";
        return { delayMs: 400, rawBody: openaiWire({ model }) };
      });
      h.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("claude-sonnet-5-5") || bodyStr.includes("Claude_B") || bodyStr.includes("claude-b") ? "claude-sonnet-5-5" : "claude-haiku-5-5";
        return { delayMs: 400, rawBody: claudeWire({ model }) };
      });

      const tickWork = Promise.all([
        h.tickCitizenOnly("gpt-a"),
        h.tickCitizenOnly("gpt-b"),
        h.tickCitizenOnly("claude-a"),
        h.tickCitizenOnly("claude-b"),
      ]);

      await until(() => h.openaiTransport.calls.length === 2 && h.claudeTransport.calls.length === 2);
      h.gate.revoke("4-citizen emergency operator shutdown drill");

      await tickWork;
      await h.waitForPendingOps();

      const gptCalls = h.openaiTransport.calls.length;
      const claudeCalls = h.claudeTransport.calls.length;
      totalSimulatedCalls += gptCalls + claudeCalls;

      // Further tick attempt after revocation
      await Promise.all([
        h.tickCitizen("gpt-a"),
        h.tickCitizen("gpt-b"),
        h.tickCitizen("claude-a"),
        h.tickCitizen("claude-b"),
      ]);

      const pass =
        gptCalls === 2 &&
        claudeCalls === 2 &&
        h.gate.snapshot.revokedFor === "4-citizen emergency operator shutdown drill" &&
        h.openaiTransport.calls.length === 2 &&
        h.claudeTransport.calls.length === 2;

      phases.push({
        phase: 7,
        id: "REHEARSAL-4C-07",
        name: "emergency_revocation_drill_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified gate.revoke() during 4 concurrent pending requests cleanly aborts in-flight dispatches and refuses all subsequent paid requests.",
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

  // Phase 8: Fail-Closed Unknown Usage Closes All 4 Citizens
  {
    const h = new GateAOfflineHarness({
      assignments: OFFLINE_2V2_ASSIGNMENTS,
    });
    try {
      await h.init();
      h.openaiTransport.setResponder(() => ({ goal: "gather_food", usage: null }));

      // gpt-a triggers unknown usage
      await h.tickCitizen("gpt-a");

      const closedReason = h.registry.accounting().experiment.closedReason;

      // Attempt calls on gpt-b, claude-a, and claude-b after closure
      h.claudeTransport.setResponder(() => ({ goal: "explore" }));
      await h.tickCitizen("gpt-b");
      await h.tickCitizen("claude-a");
      await h.tickCitizen("claude-b");

      const openaiCalls = h.openaiTransport.calls.length;
      const claudeCalls = h.claudeTransport.calls.length;

      const pass =
        typeof closedReason === "string" &&
        /usage|unverified/i.test(closedReason) &&
        openaiCalls === 1 && // only the first call that caused the hold
        claudeCalls === 0;

      phases.push({
        phase: 8,
        id: "REHEARSAL-4C-08",
        name: "fail_closed_unknown_usage_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified an unmeasured response on one citizen halts admissions across the entire 4-citizen cluster.",
        receipts: {
          transport: "simulated_mock",
          closedReason,
          openaiCallsAfterClosure: openaiCalls,
          claudeCallsAfterClosure: claudeCalls,
        },
      });
    } finally {
      await h.stop().catch(() => undefined);
    }
  }

  // Phase 9: Graceful Shutdown with Complete Store & State Preservation (4 Citizens)
  {
    const dir = mkdtempSync(join(tmpdir(), "rehearsal-4c-shutdown-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "rehearsal-4c-audit.db");

    try {
      const h = new GateAOfflineHarness({
        assignments: OFFLINE_2V2_ASSIGNMENTS,
        databasePath: dbPath,
      });
      await h.init();

      h.openaiTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("gpt-4.1-mini") || bodyStr.includes("GPT_B") || bodyStr.includes("gpt-b") ? "gpt-4.1-mini" : "gpt-4o-mini";
        return {
          goal: "gather_wood",
          rawBody: openaiWire({ model, usage: { input_tokens: 150, output_tokens: 25 } }),
        };
      });
      h.claudeTransport.setResponder((req) => {
        const bodyStr = JSON.stringify(req.body);
        const model = bodyStr.includes("claude-sonnet-5-5") || bodyStr.includes("Claude_B") || bodyStr.includes("claude-b") ? "claude-sonnet-5-5" : "claude-haiku-5-5";
        return {
          goal: "mine_stone",
          rawBody: claudeWire({ model, usage: { input_tokens: 160, output_tokens: 28 } }),
        };
      });

      await Promise.all([
        h.tickCitizen("gpt-a"),
        h.tickCitizen("gpt-b"),
        h.tickCitizen("claude-a"),
        h.tickCitizen("claude-b"),
      ]);

      totalSimulatedCalls += h.openaiTransport.calls.length + h.claudeTransport.calls.length;

      await h.stop();

      const auditStore = new CivilizationStore(dbPath);
      const events = auditStore.listAllEventsForObserver();
      const decisions = events.filter((e) => e.type === "LLMDecisionMade");
      auditStore.close();

      const pass =
        h.manager.pendingOps() === 0 &&
        decisions.length === 4 &&
        decisions.some((e) => e.citizenId === "gpt-a") &&
        decisions.some((e) => e.citizenId === "gpt-b") &&
        decisions.some((e) => e.citizenId === "claude-a") &&
        decisions.some((e) => e.citizenId === "claude-b");

      phases.push({
        phase: 9,
        id: "REHEARSAL-4C-09",
        name: "graceful_shutdown_integrity_4_citizens",
        status: pass ? "PASS" : "FAIL",
        details: "Verified graceful stop drains pending ops and preserves complete persisted event records on disk for all 4 citizens.",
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
    disclaimer: OFFLINE_2V2_REHEARSAL_DISCLAIMER,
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
      simulatedRequestsExecuted: totalSimulatedCalls,
      simulatedSpendUsd: totalSimulatedSpendUsd,
    },
  };
}
