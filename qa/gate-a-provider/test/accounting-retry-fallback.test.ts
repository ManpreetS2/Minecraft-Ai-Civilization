import { describe, it } from "vitest";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, cost, DECISION, emit, expect, GPT4O_MINI, HAIKU_55, install, openaiWire, ready, sleep, until, withTimeout } from "./support.js";

install();
type Fam = "gpt" | "claude";
const ID: Record<Fam, string> = { gpt: "gpt-a", claude: "claude-a" };
const wire = (f: Fam, o: Record<string, unknown> = {}) => (f === "gpt" ? openaiWire(o) : claudeWire(o));
const transport = (h: Awaited<ReturnType<typeof ready>>, f: Fam) => (f === "gpt" ? h.openaiTransport : h.claudeTransport);
const other = (f: Fam): Fam => (f === "gpt" ? "claude" : "gpt");

describe("per-call token, request and price accounting", () => {
  it("20 interleaved concurrent decisions: every citizen total equals the independently recomputed sum, and experiment == sum of citizens", async () => {
    const h = await ready({ maxConcurrency: 2, maxRequestsPerRun: 100, spendAllowanceUsd: 1 });
    let gi = 0, ci = 0;
    const gUse: Array<[number, number]> = [], cUse: Array<[number, number]> = [];
    h.openaiTransport.setResponder(async () => { const u: [number, number] = [100 + 13 * gi, 20 + 3 * gi]; gi += 1; gUse.push(u); await sleep(5 + (gi % 4) * 7); return { rawBody: openaiWire({ usage: { input_tokens: u[0], output_tokens: u[1], total_tokens: u[0] + u[1] } }) }; });
    h.claudeTransport.setResponder(async () => { const u: [number, number] = [200 + 11 * ci, 30 + 5 * ci]; ci += 1; cUse.push(u); await sleep(4 + (ci % 5) * 6); return { rawBody: claudeWire({ usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }; });
    for (let i = 0; i < 10; i++) { await h.tickBoth(); }
    const acc = h.registry.accounting();
    const g = acc.citizens["gpt-a"]!, c = acc.citizens["claude-a"]!;
    expect(g.requests).toBe(10); expect(c.requests).toBe(10);
    expect(g.inputTokens).toBe(gUse.reduce((s, u) => s + u[0], 0));
    expect(g.outputTokens).toBe(gUse.reduce((s, u) => s + u[1], 0));
    expect(c.inputTokens).toBe(cUse.reduce((s, u) => s + u[0], 0));
    expect(c.outputTokens).toBe(cUse.reduce((s, u) => s + u[1], 0));
    expect(g.estimatedSpendUsd).toBeCloseTo(gUse.reduce((s, u) => s + cost(GPT4O_MINI, u[0], u[1]), 0), 8);
    expect(c.estimatedSpendUsd).toBeCloseTo(cUse.reduce((s, u) => s + cost(HAIKU_55, u[0], u[1]), 0), 8);
    expect(acc.experiment.requestsUsed).toBe(g.requests + c.requests);
    expect(acc.experiment.spendUsd).toBeCloseTo(g.estimatedSpendUsd + c.estimatedSpendUsd, 10);
    expect(acc.experiment.inFlight).toBe(0);
    expect(g.reservedUsd + c.reservedUsd).toBe(0);
    // every recorded wire call carried its own family's key, never the other's
    expect(h.openaiTransport.calls.every((x) => x.apiKey.startsWith("sk-proj-"))).toBe(true);
    expect(h.claudeTransport.calls.every((x) => x.apiKey.startsWith("sk-ant-api03-"))).toBe(true);
  });

  it("both citizens are genuinely IN FLIGHT at the same time (gate.inFlight === 2) and finish independently", async () => {
    const h = await ready({ assignments: withTimeout(30_000), maxConcurrency: 2 });
    let rg!: () => void, rc!: () => void;
    const pg = new Promise<void>((r) => { rg = r; }), pc = new Promise<void>((r) => { rc = r; });
    h.openaiTransport.setResponder(async () => { await pg; return { rawBody: openaiWire() }; });
    h.claudeTransport.setResponder(async () => { await pc; return { rawBody: claudeWire() }; });
    await h.tickCitizenOnly("gpt-a"); await h.tickCitizenOnly("claude-a");
    await until(() => h.registry.accounting().experiment.inFlight === 2, 3000, "two in flight");
    rc();
    await until(() => h.getCitizenRuntime("claude-a")?.pendingLlm !== undefined);
    expect(h.getCitizenRuntime("gpt-a")!.llmBusy).toBe(true);
    expect(h.registry.accounting().experiment.inFlight).toBe(1);
    rg();
    await until(() => h.getCitizenRuntime("gpt-a")?.pendingLlm !== undefined);
    expect(h.registry.accounting().experiment.inFlight).toBe(0);
  });

  it("a slow GPT reply does not delay Claude's completed decision (measured)", async () => {
    const h = await ready({ assignments: withTimeout(30_000) });
    h.openaiTransport.setResponder(() => ({ delayMs: 600, rawBody: undefined, goal: "explore" }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    const t0 = Date.now();
    await h.tickCitizenOnly("gpt-a");
    await h.tickCitizenOnly("claude-a");
    await until(() => h.getCitizenRuntime("claude-a")?.pendingLlm !== undefined);
    const claudeMs = Date.now() - t0;
    expect(claudeMs).toBeLessThan(400);
    h.registry.providerFor("gpt-a").cancel();
  });

  it("per-citizen limits are independent: GPT exhausting ITS OWN request/spend cap does not stop Claude", async () => {
    const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "gpt-a" ? { ...a, limits: { maxRequests: 1 } } : a));
    const h = await ready({ assignments });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth(); await h.tickBoth(); await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(1);
    expect(h.claudeTransport.calls).toHaveLength(3);
    expect(h.registry.accounting().citizens["gpt-a"]!.refused).toBeGreaterThan(0);
  });

  it("a refused admission (concurrency) consumes no request and reserves nothing", async () => {
    const h = await ready({ assignments: withTimeout(30_000), maxConcurrency: 1 });
    h.openaiTransport.setResponder(() => ({ hang: true }));
    await h.tickCitizenOnly("gpt-a");
    await until(() => h.openaiTransport.calls.length === 1);
    const before = h.registry.accounting();
    await h.tickCitizenOnly("claude-a"); // not tickCitizen: that would also wait for GPT's deliberately hung request
    await until(() => h.skips().some((x) => /concurrency/i.test(x)), 3000, "concurrency refusal");
    const after = h.registry.accounting();
    expect(h.claudeTransport.calls).toHaveLength(0);
    expect(after.experiment.requestsUsed).toBe(before.experiment.requestsUsed);
    expect(after.citizens["claude-a"]!.requests).toBe(0);
    expect(after.citizens["claude-a"]!.reservedUsd).toBe(0);
    expect(after.citizens["claude-a"]!.refused).toBe(1);
    h.registry.providerFor("gpt-a").cancel();
  });

  it("Claude cache-token usage is charged at least at its real rate (cache write 1.25x input, cache read >= 1x here)", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 800, cache_read_input_tokens: 200 } }) }));
    await h.tickCitizen("claude-a");
    const a = h.registry.accounting().citizens["claude-a"]!;
    const trueCost = 1000 * HAIKU_55.in + 800 * HAIKU_55.in * 1.25 + 200 * HAIKU_55.in * 0.1 + 100 * HAIKU_55.out;
    expect(a.estimatedSpendUsd).toBeGreaterThanOrEqual(trueCost - 1e-12); // never UNDER-states cost
    expect(a.estimatedSpendUsd).toBeLessThan(trueCost * 1.5); // and stays a sane upper estimate
  });

  it("[LATENT, config-dependent] Haiku's price rises 5x above a 100K-token prompt, but a citizen may be configured with maxInputTokens above 100K", async () => {
    // The default (16K) is safe. This documents that the repo does not stop a larger configuration from under-pricing.
    const big = DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "claude-a" ? { ...a, maxInputTokens: 300_000 } : a));
    const h = await ready({ assignments: big }); // construction is accepted
    expect(h.registry.providerFor("claude-a").assignment.maxInputTokens).toBe(300_000);
    // Anthropic bills a 150K-token prompt at $0.50/MTok, the repo prices it at $0.10/MTok.
    const reported = h.registry; void reported;
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 150_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
    await h.tickCitizen("claude-a");
    const est = h.registry.accounting().citizens["claude-a"]!.estimatedSpendUsd;
    const real = 150_000 * 0.5e-6 + 100 * 2.5e-6;
    expect(est).toBeLessThan(real / 3); // under-estimates by ~5x; documented, not exercised by the default 16K config
  });
});

describe("billable attempts and unknown usage (both families)", () => {
  const unknownModes: Array<[string, (f: Fam) => string]> = [
    ["usage object missing", (f) => wire(f, { usage: null })],
    ["negative token count", (f) => wire(f, { usage: { input_tokens: -5, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })],
    ["fractional token count", (f) => wire(f, { usage: { input_tokens: 10.5, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })],
    ["string token count", (f) => wire(f, { usage: { input_tokens: "120", output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })],
    ["200 with an unreadable (non-JSON) body", () => "<html>gateway ok</html>"],
  ];
  for (const f of ["gpt", "claude"] as const) {
    for (const [name, body] of unknownModes) {
      it(`${f}: ${name} -> unverified hold, shared budget CLOSED, the OTHER citizen is refused, nothing silently free`, async () => {
        const h = await ready();
        transport(h, f).setResponder(() => ({ rawBody: body(f) }));
        transport(h, other(f)).setResponder(() => ({ rawBody: wire(other(f)) }));
        await h.tickCitizen(ID[f]);
        const acc = h.registry.accounting();
        expect(acc.experiment.closed).toBe(true);
        expect(acc.citizens[ID[f]]!.unverifiedHoldUsd).toBeGreaterThan(0);
        expect(acc.citizens[ID[f]]!.reservedUsd).toBe(0);
        expect(acc.citizens[ID[f]]!.estimatedSpendUsd).toBe(0);
        expect(acc.experiment.inFlight).toBe(0);
        await h.tickCitizen(ID[other(f)]);
        expect(transport(h, other(f)).calls).toHaveLength(0); // one provider's anomaly stops ALL paid inference (documented kill-switch)
        expect(h.skips().length).toBeGreaterThan(0);
      });
    }
  }

  it("claude: wrong response model (silent provider/model swap) -> fail-closed with a hold", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ model: "claude-opus-5-5" }) }));
    await h.tickCitizen("claude-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
    expect(h.registry.accounting().citizens["claude-a"]!.unverifiedHoldUsd).toBeGreaterThan(0);
  });

  it("claude: non-standard service tier / speed in usage -> fail-closed (price table would not apply)", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "priority" } }) }));
    await h.tickCitizen("claude-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });

  for (const f of ["gpt", "claude"] as const) {
    it(`${f}: a BILLED reply that cannot be used (garbage decision text) still charges its reported usage`, async () => {
      const h = await ready();
      transport(h, f).setResponder(() => ({ rawBody: wire(f, { text: "I'm sorry, I can't produce JSON", usage: f === "gpt" ? { input_tokens: 321, output_tokens: 12 } : { input_tokens: 321, output_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
      await h.tickCitizen(ID[f]);
      const a = h.registry.accounting().citizens[ID[f]]!;
      expect(a.inputTokens).toBe(321);
      expect(a.estimatedSpendUsd).toBeCloseTo(cost(f === "gpt" ? GPT4O_MINI : HAIKU_55, 321, 12), 9);
      expect(h.getCitizenRuntime(ID[f])!.pendingLlm).toBeUndefined();
      expect(h.registry.accounting().experiment.closed).toBe(false); // known usage: the run stays open
    });
  }

  it("claude: stop_reason 'refusal' and 'max_tokens' replies are billed (usage known) and applied as failures, not decisions", async () => {
    for (const stop of ["refusal", "max_tokens"]) {
      const h = await ready();
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ stopReason: stop, content: [], usage: { input_tokens: 100, output_tokens: 1024, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
      await h.tickCitizen("claude-a");
      const a = h.registry.accounting().citizens["claude-a"]!;
      expect(a.outputTokens).toBe(1024);
      expect(a.estimatedSpendUsd).toBeCloseTo(cost(HAIKU_55, 100, 1024), 9);
      expect(h.getCitizenRuntime("claude-a")!.pendingLlm).toBeUndefined();
      await h.stop();
    }
  });

  it("a wire-accurate Responses body WITHOUT the SDK-only `output_text` field decodes (reads output[].content[])", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ text: DECISION("craft_tools", "wire shape") }) }));
    await h.tickCitizen("gpt-a");
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm?.goal).toBe("craft_tools");
  });

  it("a wire-accurate Messages body with an adaptive-thinking block BEFORE the text block decodes", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ thinking: true, text: DECISION("mine_stone", "thinking first") }) }));
    await h.tickCitizen("claude-a");
    expect(h.getCitizenRuntime("claude-a")!.pendingLlm?.goal).toBe("mine_stone");
  });
});

describe("retry and timeout boundaries", () => {
  for (const f of ["gpt", "claude"] as const) {
    it(`${f}: 5xx is retried exactly maxRetries times; every attempt is counted and each failed 5xx is a HOLD`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 2, timeoutMs: 10_000 }));
      const h = await ready({ assignments });
      transport(h, f).setResponder(() => ({ status: 503 }));
      await h.tickCitizen(ID[f]);
      expect(transport(h, f).calls).toHaveLength(3);
      const a = h.registry.accounting().citizens[ID[f]]!;
      expect(a.requests).toBe(3);
      expect(a.retries).toBe(2);
      expect(a.unverifiedHoldUsd).toBeGreaterThan(0);
      expect(a.reservedUsd).toBe(0);
      expect(h.registry.accounting().experiment.inFlight).toBe(0);
    });

    it(`${f}: maxRequestsPerRun is enforced MID-decision: the retry that would exceed it is never sent`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 10_000 }));
      const h = await ready({ assignments, maxRequestsPerRun: 2 });
      transport(h, f).setResponder(() => ({ status: 503 }));
      await h.tickCitizen(ID[f]);
      expect(transport(h, f).calls).toHaveLength(2);
      expect(h.registry.accounting().experiment.requestsUsed).toBe(2);
    });

    it(`${f}: a retry-after longer than the remaining deadline is NOT waited for or retried`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 1000 }));
      const h = await ready({ assignments });
      transport(h, f).setResponder(() => ({ status: f === "gpt" ? 503 : 529, retryAfterMs: 60_000 }));
      const t0 = Date.now();
      await h.tickCitizen(ID[f]);
      expect(transport(h, f).calls).toHaveLength(1);
      expect(Date.now() - t0).toBeLessThan(900);
    });

    it(`${f}: a hang is cut off at ~timeoutMs, ONE attempt, hold kept, and retries share the same deadline`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 250 }));
      const h = await ready({ assignments });
      transport(h, f).setResponder(() => ({ hang: true }));
      const t0 = Date.now();
      await h.tickCitizen(ID[f]);
      const ms = Date.now() - t0;
      expect(ms).toBeGreaterThanOrEqual(200);
      expect(ms).toBeLessThan(900);
      expect(transport(h, f).calls).toHaveLength(1);
      expect(h.registry.accounting().citizens[ID[f]]!.unverifiedHoldUsd).toBeGreaterThan(0);
      expect(h.getCitizenRuntime(ID[f])!.llmBusy).toBe(false);
    });

    it(`${f}: 503 then a hang: the whole decision (both attempts) still ends at the single deadline`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 400 }));
      const h = await ready({ assignments });
      let n = 0;
      transport(h, f).setResponder(() => { n += 1; return n === 1 ? { status: 503 } : { hang: true }; });
      const t0 = Date.now();
      await h.tickCitizen(ID[f]);
      expect(Date.now() - t0).toBeLessThan(1100);
      expect(transport(h, f).calls.length).toBe(2);
    });

    it(`${f}: 400 (request rejected) is not retried and is not held as billable`, async () => {
      const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 3, timeoutMs: 5000 }));
      const h = await ready({ assignments });
      transport(h, f).setResponder(() => ({ status: 400 }));
      await h.tickCitizen(ID[f]);
      expect(transport(h, f).calls).toHaveLength(1);
      expect(h.registry.accounting().citizens[ID[f]]!.unverifiedHoldUsd).toBe(0);
    });

    it(`${f}: an error body that echoes the API key / private memory never reaches events or evidence`, async () => {
      const { createEvent } = await import("@civ/shared");
      const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 0 })) });
      const key = f === "gpt" ? "sk-proj-offline-openai-synthetic-key" : "sk-ant-api03-offline-claude-synthetic-key";
      const secret = "ECHOED_PRIVATE_MEMORY_Z9";
      const ev = createEvent("TaskCompleted", { summary: secret, visibility: { class: "actor_private" } }, ID[f]);
      h.store.appendEvent(ev);
      h.store.addMemory({ id: "m1", citizenId: ID[f], kind: "episodic", content: secret, importance: 1, createdAt: new Date().toISOString() }, { sourceEventId: ev.id });
      transport(h, f).setResponder(() => ({ status: 500, errorBody: { error: { message: `bad request for ${key} with ${secret}`, type: "server_error" }, type: "error" } }));
      await h.tickCitizen(ID[f]);
      const everything = JSON.stringify([h.store.listAllEventsForObserver().filter((e) => e.type === "LLMSkipped"), h.registry.evidenceLog(), h.skips()]);
      expect(everything).not.toContain(key);
      expect(everything).not.toContain(secret);
    });
  }

  it("429 with retry-after retries once and the first attempt is NOT held (the request was not processed)", async () => {
    const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, maxRetries: 1, timeoutMs: 10_000 })) });
    let n = 0;
    h.openaiTransport.setResponder(() => { n += 1; return n === 1 ? { status: 429, retryAfterMs: 30 } : { rawBody: openaiWire() }; });
    await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls).toHaveLength(2);
    expect(h.registry.accounting().citizens["gpt-a"]!.unverifiedHoldUsd).toBe(0);
  });
});

describe("attribution of heuristic fallbacks", () => {
  const withFallback = (kind: "heuristic") => DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, fallback: { kind } }));

  it("the REGISTRY evidence labels a heuristic fallback as heuristic, family kept, with no tokens or cost attached to it", async () => {
    const h = await ready({ assignments: withFallback("heuristic"), spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a"); // allowance too small to reserve: refused -> fallback
    const ev = h.registry.evidenceLog().filter((e) => e.citizenId === "gpt-a");
    const last = ev[ev.length - 1]!;
    expect(last.outcome).toBe("fallback");
    expect(last.decidedBy).toBe("heuristic");
    expect(last.family).toBe("gpt");
    expect(last.inputTokens).toBeUndefined();
    expect(last.estimatedCostUsd).toBeUndefined();
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);
  });

  // CONFIRMED DEFECT (QA convention: it.fails states the desired behaviour and flips red when fixed).
  // manager.ts stamps `provider: cognition.name`; CitizenCognitionSession.name is always the PRIMARY provider's name and a HighLevelDecision
  // carries no record of who produced it, so a decision made by the local heuristic is stored as if GPT / Claude made it.
  it.fails("[DEFECT FALLBACK-ATTRIBUTION-1] the PERSISTED LLMDecisionMade event must not name a paid provider for a heuristic decision", async () => {
    const h = await ready({ assignments: withFallback("heuristic"), spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");
    const made = h.decisions();
    expect(made.length).toBeGreaterThan(0);
    for (const d of made) expect(["openai-responses", "anthropic-messages"]).not.toContain(d.provider);
  });

  it("[CHARACTERISATION of FALLBACK-ATTRIBUTION-1] with ZERO provider requests sent, the stored decisions are labelled with the paid providers", async () => {
    const h = await ready({ assignments: withFallback("heuristic"), spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);
    const byCitizen = Object.fromEntries(h.decisions().map((d) => [d.citizenId, d.provider]));
    expect(byCitizen).toEqual({ "gpt-a": "openai-responses", "claude-a": "anthropic-messages" });
    // ...while the registry's own evidence is correct, so the two records contradict each other:
    expect(h.registry.evidenceLog().filter((e) => e.outcome === "fallback").map((e) => e.decidedBy)).toEqual(["heuristic", "heuristic"]);
    // (each fallback also leaves a preceding outcome:"failed" / decidedBy:"none" row, which is a sound audit trail)
  });

  it("a fallback decision does not increment the paid session's decision count or consume any request", async () => {
    const h = await ready({ assignments: withFallback("heuristic"), spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a");
    const a = h.registry.accounting();
    expect(a.citizens["gpt-a"]!.requests).toBe(0);
    expect(a.experiment.requestsUsed).toBe(0);
  });

  it("no cross-family fallback ever: GPT refused for budget never reaches Claude's transport (and vice versa)", async () => {
    const h = await ready({ spendAllowanceUsd: 0.00005 }); // no fallback configured
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);
    expect(h.decisions()).toHaveLength(0);
  });

  it("a transport failure (5xx) with a heuristic fallback configured is NOT silently replaced by the heuristic", async () => {
    const h = await ready({ assignments: withFallback("heuristic").map((a) => ({ ...a, maxRetries: 0 })) });
    h.openaiTransport.setResponder(() => ({ status: 500 }));
    await h.tickCitizen("gpt-a");
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined();
    expect(h.registry.evidenceLog().filter((e) => e.citizenId === "gpt-a").every((e) => e.outcome !== "fallback")).toBe(true);
  });
});

void emit;
