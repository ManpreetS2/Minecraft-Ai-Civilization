import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createJsonFileCitizenSessionStore, PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { estimateCloudCostUsd } from "../../../packages/cognition/src/cloud-prices.js";
import { DEFAULT_1V1_ASSIGNMENTS, GPT4O_MINI, claudeWire, cost, expect, install, makeHarness, openaiWire, ready, until, withTimeout } from "./support.js";

/**
 * LIVE-READINESS REGRESSIONS for PR #80 (source 77b8b8ad7b65b8a6013b1a1e4297924e6ff4ac47).
 *
 * Every test here is an ORDINARY assertion of the desired behaviour. Against the vulnerable source they FAIL; that is intentional and
 * they must stay red until the defect is fixed. Nothing is wrapped in it.fails, skipped or weakened. Tests that pass against the
 * vulnerable source are controls: they prove the red tests discriminate (they pin behaviour that is already correct).
 *
 * RR-1  GPT must need the same owner approval as Claude.
 * RR-2  GPT dispatch must stop at gate.revoke(), including a retry already in progress.
 * RR-3  A new run id must not silently reset approved spending limits.
 * RR-4  A stored decision event must not credit a paid provider for a decision the local heuristic made.
 * RR-5  gpt-6-luna (reasoning model): wire compatibility, own pricing, no silent reuse of another model's pricing.
 *
 * Facts used for gpt-6-luna (OpenAI model + reasoning guide pages, fetched 2026-11-09): id `gpt-6-luna` (no dated snapshot), $0.10 in /
 * $0.50 out per 1M (cached input $0.01), prompts over 272K input tokens priced 2x input and 1.5x output, reasoning model
 * (`reasoning.effort` none|low|medium(default)|high|xhigh|max), reasoning tokens billed as output and counted inside `max_output_tokens`,
 * `usage.output_tokens_details.reasoning_tokens` is a subset of `output_tokens`, cap hit during reasoning => `status:"incomplete"`,
 * `incomplete_details.reason:"max_output_tokens"`, possibly with no visible text.
 */
install();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-rr-")); dirs.push(d); return d; };
const PAID = ["openai-responses", "anthropic-messages"];
type Fam = "gpt" | "claude";
const ID: Record<Fam, string> = { gpt: "gpt-a", claude: "claude-a" };
const tr = (h: Awaited<ReturnType<typeof ready>>, f: Fam) => (f === "gpt" ? h.openaiTransport : h.claudeTransport);
const paidCalls = (h: Awaited<ReturnType<typeof ready>>) => h.openaiTransport.calls.length + h.claudeTransport.calls.length;

describe("RR-1 GPT requires the same owner approval as Claude", () => {
  it("when the approval names a different run, NEITHER citizen sends a paid request", async () => {
    const h = await ready({ envOverrides: { [PAID_RUN_APPROVAL_ENV]: "approval-for-some-other-run" } });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(h.claudeTransport.calls).toHaveLength(0); // control: already true for Claude
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.decisions()).toHaveLength(0);
  });

  it("when the approval variable is absent, neither citizen sends (default deny)", async () => {
    const h = await ready({ envOverrides: { [PAID_RUN_APPROVAL_ENV]: "" } });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(paidCalls(h)).toBe(0);
  });

  it("the owner-approval gate counts EVERY paid attempt from EITHER family (1 GPT + 1 Claude request => 2 taken)", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(paidCalls(h)).toBe(2);
    expect(h.gate.snapshot.requestsTaken).toBe(2);
  });

  it("each refused attempt is recorded by the gate, not silently skipped (denied counter advances for GPT too)", async () => {
    const h = await ready({ envOverrides: { [PAID_RUN_APPROVAL_ENV]: "approval-for-some-other-run" } });
    await h.tickBoth();
    expect(h.gate.snapshot.denied).toBeGreaterThanOrEqual(2);
  });

  it("control: with a valid approval both citizens send", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);
  });
});

describe("RR-2 dispatch stops at gate.revoke() for every family", () => {
  it("revoked before the first request: no paid request leaves the process", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(h.claudeTransport.calls).toHaveLength(0);
    expect(h.openaiTransport.calls).toHaveLength(0);
  });

  it("revoked after a successful round: the NEXT round sends nothing from either citizen", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(paidCalls(h)).toBe(2);
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(1);
  });

  for (const f of ["gpt", "claude"] as const) {
    it(`${f}: a retry already in progress is NOT sent once the gate is revoked`, async () => {
      const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 10_000 })) });
      tr(h, f).setResponder(() => { h.gate.revoke("operator emergency stop"); return { status: 503 }; });
      await h.tickCitizen(ID[f]);
      expect(tr(h, f).calls).toHaveLength(1); // the first attempt was already out; no further attempt may follow the revocation
    });
  }

  it("after revoke the stop is visible to the operator: denials are counted for GPT as well as Claude", async () => {
    const h = await ready();
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(h.gate.snapshot.denied).toBeGreaterThanOrEqual(2);
    expect(h.gate.snapshot.revokedFor).toBe("operator emergency stop");
  });

  it("control: manager.stop() halts both citizens (the real stop path)", async () => {
    const h = await ready();
    h.registry.closeAll();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(paidCalls(h)).toBe(0);
  });
});

describe("RR-3 a new run id must not silently reset approved spending limits", () => {
  const spendOne = async (runId: string, sessions: string, max = 2) => {
    const h = await ready({ runId, maxRequestsPerRun: max, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: { input_tokens: 5000, output_tokens: 500 } }) }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 5000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
    await h.tickBoth();
    const acc = h.registry.accounting();
    await h.stop();
    return acc;
  };

  it("restart under a NEW run id either is refused or carries the prior spend, requests and holds forward", async () => {
    const sessions = join(tmp(), "sessions.json");
    const before = await spendOne("live-1v1-trial-20261109-100000", sessions);
    expect(before.experiment.requestsUsed).toBe(2);
    let refused = false;
    let after: ReturnType<Awaited<ReturnType<typeof ready>>["registry"]["accounting"]> | undefined;
    try {
      const h2 = await ready({ runId: "live-1v1-trial-20261109-100500", maxRequestsPerRun: 2, sessionStore: createJsonFileCitizenSessionStore(sessions) });
      after = h2.registry.accounting();
    } catch (error) { refused = true; expect(String(error)).toMatch(/run|session|resum|prior|previous|budget|spend/i); }
    if (!refused) {
      expect(after!.experiment.requestsUsed).toBeGreaterThanOrEqual(before.experiment.requestsUsed);
      expect(after!.experiment.spendUsd).toBeGreaterThanOrEqual(before.experiment.spendUsd - 1e-12);
      expect(after!.citizens["gpt-a"]!.estimatedSpendUsd).toBeGreaterThanOrEqual(before.citizens["gpt-a"]!.estimatedSpendUsd - 1e-12);
    }
    expect(refused || after!.experiment.requestsUsed >= before.experiment.requestsUsed).toBe(true);
  });

  it("the run's request ceiling still binds after a restart under a new run id: total paid requests across both runs never exceed it", async () => {
    const sessions = join(tmp(), "sessions.json");
    await spendOne("run-A", sessions, 2);
    let total = 2;
    try {
      const h2 = await ready({ runId: "run-B", maxRequestsPerRun: 2, sessionStore: createJsonFileCitizenSessionStore(sessions) });
      h2.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
      h2.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await h2.tickBoth();
      total += h2.openaiTransport.calls.length + h2.claudeTransport.calls.length;
    } catch (error) { expect(String(error)).toMatch(/run|session|resum|prior|previous|budget|spend/i); } // refusing to start keeps the ceiling
    expect(total).toBeLessThanOrEqual(2);
  });

  it("a spend allowance consumed under run A is not available again under run B", async () => {
    // Calibrate with a throwaway harness: R = what one single-attempt request must be able to reserve.
    const calib = await ready({ assignments: withTimeout(30_000).map((a) => ({ ...a, maxRetries: 0 })) });
    calib.openaiTransport.setResponder(() => ({ hang: true }));
    await calib.tickCitizenOnly("gpt-a");
    await until(() => calib.openaiTransport.calls.length === 1);
    const R = calib.registry.accounting().experiment.reservedUsd;
    calib.registry.providerFor("gpt-a").cancel();
    expect(R).toBeGreaterThan(0);
    const oneCall = cost(GPT4O_MINI, 1000, 100);
    // Allowance fits exactly two calls IN TOTAL: one more after the first has settled, never a third.
    const allowance = R + oneCall + 1e-9;
    const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 0 }));
    const sessions = join(tmp(), "sessions.json");
    const answer = () => ({ rawBody: openaiWire({ usage: { input_tokens: 1000, output_tokens: 100 } }) });

    const h1 = await ready({ runId: "run-A", assignments, spendAllowanceUsd: allowance, maxRequestsPerRun: 50, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h1.openaiTransport.setResponder(answer);
    await h1.tickCitizen("gpt-a");
    expect(h1.openaiTransport.calls).toHaveLength(1); // precondition: run A really spent
    expect(h1.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBeCloseTo(oneCall, 9);
    await h1.stop();

    let sent = 0;
    try {
      const h2 = await ready({ runId: "run-B", assignments, spendAllowanceUsd: allowance, maxRequestsPerRun: 50, sessionStore: createJsonFileCitizenSessionStore(sessions) });
      h2.openaiTransport.setResponder(answer);
      for (let i = 0; i < 6; i++) await h2.tickCitizen("gpt-a");
      sent = h2.openaiTransport.calls.length;
    } catch (error) { expect(String(error)).toMatch(/run|session|resum|prior|previous|budget|spend/i); }
    expect(sent).toBeLessThanOrEqual(1); // carried: one more fits. Reset: two fit, so a reset shows up as sent === 2
  });

  it("control: restart under the SAME run id carries spend, requests and holds", async () => {
    const sessions = join(tmp(), "sessions.json");
    const before = await spendOne("run-same", sessions, 100);
    const h2 = await ready({ runId: "run-same", sessionStore: createJsonFileCitizenSessionStore(sessions) });
    const after = h2.registry.accounting();
    expect(after.experiment.requestsUsed).toBe(before.experiment.requestsUsed);
    expect(after.experiment.spendUsd).toBeCloseTo(before.experiment.spendUsd, 12);
  });
});

describe("RR-4 stored events never credit a paid provider with a heuristic decision", () => {
  const withFallback = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, fallback: { kind: "heuristic" as const } }));
  const heuristicRun = async () => {
    const h = await ready({ assignments: withFallback, spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");
    return h;
  };

  it("zero requests were sent, yet the heuristic did decide (precondition, passes)", async () => {
    const h = await heuristicRun();
    expect(paidCalls(h)).toBe(0);
    expect(h.registry.evidenceLog().filter((e) => e.outcome === "fallback").map((e) => e.decidedBy)).toEqual(["heuristic", "heuristic"]);
    expect(h.decisions()).toHaveLength(2);
  });

  it("the stored LLMDecisionMade provider is not a paid provider", async () => {
    const h = await heuristicRun();
    for (const d of h.decisions()) expect(PAID).not.toContain(d.provider);
  });

  it("the stored provider AGREES with the registry's own evidence for the same citizen", async () => {
    const h = await heuristicRun();
    const evidence = h.registry.evidenceLog();
    for (const d of h.decisions()) {
      const decidedBy = evidence.filter((e) => e.citizenId === d.citizenId && (e.outcome === "decided" || e.outcome === "fallback")).at(-1)?.decidedBy;
      expect(d.provider).toBe(decidedBy);
    }
  });

  it("control: a genuinely paid decision is stored under its paid provider", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    const byCitizen = Object.fromEntries(h.decisions().map((d) => [d.citizenId, d.provider]));
    expect(byCitizen).toEqual({ "gpt-a": "openai-responses", "claude-a": "anthropic-messages" });
  });

  it("control: a LLMSkipped event for a paid attempt that really failed (5xx) still names the paid provider, because that provider was tried", async () => {
    const h = await ready({ assignments: withFallback.map((a) => ({ ...a, maxRetries: 0 })) });
    h.openaiTransport.setResponder(() => ({ status: 500 }));
    await h.tickCitizen("gpt-a");
    const skipped = h.store.listAllEventsForObserver().filter((e) => e.type === "LLMSkipped" && e.citizenId === "gpt-a");
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((e) => e.payload.provider === "openai-responses")).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------ gpt-6-luna */
const LUNA = { in: 0.1e-6, out: 0.5e-6 };
function lunaWire(o: { text?: string; usage?: Record<string, unknown> | null; status?: "completed" | "incomplete"; model?: string; serviceTier?: string; message?: boolean } = {}): string {
  const incomplete = o.status === "incomplete";
  const body: Record<string, unknown> = {
    id: "resp_qa_luna_1", object: "response", created_at: 1_790_000_100, status: o.status ?? "completed",
    incomplete_details: incomplete ? { reason: "max_output_tokens" } : null, error: null,
    model: o.model ?? "gpt-6-luna", service_tier: o.serviceTier ?? "default",
    output: [
      { id: "rs_qa_luna_1", type: "reasoning", summary: [] },
      ...(o.message === false ? [] : [{ type: "message", id: "msg_qa_luna_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: o.text ?? JSON.stringify({ goal: "gather_wood", priority: 0.7, reason: "luna", targetCitizenId: null, communication: null }), annotations: [] }] }]),
    ],
  };
  if (o.usage !== null) body.usage = o.usage ?? { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 80 }, total_tokens: 1020 };
  return JSON.stringify(body);
}
const lunaAssignments = (over: Record<string, unknown> = {}) => DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "gpt-a" ? { ...a, model: "gpt-6-luna", effort: "low" as const, maxOutputTokens: 1024, ...over } : a));

describe("RR-5 gpt-6-luna wire compatibility and pricing", () => {
  it("the registry accepts a gpt-6-luna citizen (with a reasoning effort) and has a price for it", () => {
    expect(() => makeHarness({ assignments: lunaAssignments() })).not.toThrow();
  });

  it("gpt-6-luna has its OWN documented price ($0.10 in / $0.50 out per 1M), not gpt-4o-mini's ($0.15 / $0.60)", () => {
    expect(estimateCloudCostUsd({ model: "gpt-6-luna", inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(0.6, 8);
    expect(estimateCloudCostUsd({ model: "gpt-6-luna", inputTokens: 1_000_000, outputTokens: 0 })).not.toBeCloseTo(estimateCloudCostUsd({ model: "gpt-4o-mini", inputTokens: 1_000_000, outputTokens: 0 }), 8);
  });

  it("control: a model with no configured price is refused at assignment (cost cannot be bounded)", () => {
    expect(() => makeHarness({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "gpt-a" ? { ...a, model: "gpt-6-luna-pro-unpriced" } : a)) })).toThrow();
  });

  it("the request body is valid for a reasoning model: model, explicit reasoning.effort, strict json_schema, store:false, bounded output, no temperature", async () => {
    const h = await ready({ assignments: lunaAssignments() });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire() }));
    await h.tickCitizen("gpt-a");
    const body = h.openaiTransport.calls[0]!.body as { model?: string; reasoning?: unknown; text: { format: unknown }; store?: unknown; max_output_tokens?: unknown };
    expect(body.model).toBe("gpt-6-luna");
    expect(body.reasoning).toEqual({ effort: "low" }); // never rely on the model default (medium), which can consume the output cap
    expect(body.text.format).toMatchObject({ type: "json_schema", strict: true });
    expect(body.store).toBe(false);
    expect(body.max_output_tokens).toBe(1024);
    expect(body).not.toHaveProperty("temperature");
  });

  it("a wire-accurate reply (reasoning item BEFORE the message, reasoning tokens inside output_tokens) decodes and is priced at luna's rate", async () => {
    const h = await ready({ assignments: lunaAssignments() });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 80 }, total_tokens: 1020 } }) }));
    await h.tickCitizen("gpt-a");
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm?.goal).toBe("gather_wood");
    const a = h.registry.accounting().citizens["gpt-a"]!;
    expect(a.inputTokens).toBe(900);
    expect(a.outputTokens).toBe(120); // reasoning tokens are part of output_tokens: not added again, not dropped
    expect(a.estimatedSpendUsd).toBeCloseTo(cost(LUNA, 900, 120), 9);
    expect(a.estimatedSpendUsd).not.toBeCloseTo(cost(GPT4O_MINI, 900, 120), 9);
  });

  it("a reply cut off DURING reasoning (status incomplete, no message item) is billed, makes no decision, keeps the run open, and is not retried", async () => {
    const h = await ready({ assignments: lunaAssignments({ maxRetries: 2, maxOutputTokens: 256 }) });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ status: "incomplete", message: false, usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 256, output_tokens_details: { reasoning_tokens: 256 }, total_tokens: 1156 } }) }));
    await h.tickCitizen("gpt-a");
    const a = h.registry.accounting().citizens["gpt-a"]!;
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(a.outputTokens).toBe(256);
    expect(a.estimatedSpendUsd).toBeCloseTo(cost(LUNA, 900, 256), 9);
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined();
    expect(h.registry.accounting().experiment.closed).toBe(false);
  });

  it("the same incomplete reply on the currently allowlisted gpt-4o-mini is also billed, not retried, and makes no decision (control)", async () => {
    const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 2 })) });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ model: "gpt-4o-mini-2024-07-18", status: "incomplete", message: false, usage: { input_tokens: 900, output_tokens: 256, total_tokens: 1156 } }) }));
    await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.registry.accounting().citizens["gpt-a"]!.outputTokens).toBe(256);
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined();
  });

  for (const tier of ["flex", "priority", "scale"]) {
    it(`a reply served at service_tier '${tier}' (price not modelled) fails closed with a hold`, async () => {
      const h = await ready({ assignments: lunaAssignments() });
      h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ serviceTier: tier }) }));
      await h.tickCitizen("gpt-a");
      expect(h.registry.accounting().experiment.closed).toBe(true);
      expect(h.registry.accounting().citizens["gpt-a"]!.unverifiedHoldUsd).toBeGreaterThan(0);
    });
  }

  it("a prompt over luna's 272K-token tier is refused at assignment OR priced at the tier (2x input, 1.5x output); never at the base rate", async () => {
    await ready({ assignments: lunaAssignments() }); // precondition: luna itself must be supported, otherwise "refused" below proves nothing
    let refused = false;
    let spend = 0;
    try {
      const h = await ready({ assignments: lunaAssignments({ maxInputTokens: 400_000 }) });
      h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ usage: { input_tokens: 300_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 100 }, total_tokens: 300_200 } }) }));
      await h.tickCitizen("gpt-a");
      spend = h.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd;
    } catch (error) { refused = true; expect(String(error)).toMatch(/input|token|272|tier|long.?context|limit/i); }
    const tiered = 300_000 * 0.2e-6 + 200 * 0.75e-6;
    expect(refused || spend >= tiered - 1e-9).toBe(true);
  });

  it("cached input is never priced BELOW its documented rate (spend is an upper bound of the true cost)", async () => {
    const h = await ready({ assignments: lunaAssignments() });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 1050 } }) }));
    await h.tickCitizen("gpt-a");
    const trueCost = 400 * 0.1e-6 + 600 * 0.01e-6 + 50 * 0.5e-6;
    expect(h.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBeGreaterThanOrEqual(trueCost - 1e-12);
  });

  /* Deprecated-model pricing must not be silently reused for a reply from some OTHER model. */
  it("gpt-6-luna assigned but a different model (gpt-4o-mini) reports having served the call: fail closed, do NOT price it at luna's rate", async () => {
    const h = await ready({ assignments: lunaAssignments() });
    h.openaiTransport.setResponder(() => ({ rawBody: lunaWire({ model: "gpt-4o-mini-2024-07-18" }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
    expect(h.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBe(0);
    expect(h.registry.accounting().citizens["gpt-a"]!.unverifiedHoldUsd).toBeGreaterThan(0);
  });

  it("gpt-4o-mini assigned but a successor reports having served the call (alias retargeted after shutdown): fail closed, do NOT reuse the deprecated model's price", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: "gpt-6-luna" }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
    expect(h.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBe(0);
  });

  it("control: a dated snapshot of the SAME assigned alias (gpt-4o-mini-2024-07-18) is accepted and priced normally", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: "gpt-4o-mini-2024-07-18", usage: { input_tokens: 1000, output_tokens: 100 } }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(false);
    expect(h.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBeCloseTo(cost(GPT4O_MINI, 1000, 100), 9);
  });

  it("control: Claude already refuses a reply from a different model (the behaviour the OpenAI path should match)", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ model: "claude-opus-5-5" }) }));
    await h.tickCitizen("claude-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });
});

