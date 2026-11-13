import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { CitizenProviderRegistry, createJsonFileCitizenSessionStore, PaidRequestGate, PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { assertOpenAiConfig } from "../../../packages/cognition/src/openai-responses.js";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, expect, install, openaiWire, ready } from "../../gate-a-provider/test/support.js";

/**
 * Independent Round 4 QA of the frozen provider-safety stack (PR #145 M1, #146 M2, #147 M3, #148 M4).
 * Written fresh against the M4 tree: it does NOT reuse the earlier #107/#108/#110/#122 assertions (those are re-run unmodified separately).
 * OFFLINE only: simulated transports, the repo's real socket/DNS guard, synthetic sentinel keys. Ordinary assertions only: no it.fails, no skip.
 *
 * Section C (core closure) probes the claimed fixes from angles the earlier QA did not use. Section R (residual) states DESIRED behaviour for
 * hardening gaps found while reading the code; a test marked [RESIDUAL] that fails is an open residual risk, not a regression of a claimed fix.
 */
install();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-r4-")); dirs.push(d); return d; };
const validGate = (runId = "r4", maxRequests = 50) =>
  PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId, maxRequests, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: runId } });
const ok200 = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
const gptOnly = (model = "gpt-4o") => DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.family === "gpt" ? { ...a, model } : a));

/** Live-shaped registry (allowPaidRequests + valid gate); the injected fetch is the only possible egress and counts every call. */
function liveShaped(family: "gpt" | "claude", secret: string, over: { allowPaidRequests?: boolean; gate?: boolean } = {}) {
  let sent = 0;
  const base = DEFAULT_1V1_ASSIGNMENTS.find((a) => a.family === family)!;
  const allowPaid = over.allowPaidRequests ?? true;
  const make = () =>
    new CitizenProviderRegistry({
      runId: "r4",
      assignments: [base],
      experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 },
      resolveSecret: () => secret,
      allowPaidRequests: allowPaid,
      ...(over.gate === false ? {} : { gate: validGate() }),
      fetchImpl: (async () => { sent += 1; return ok200(openaiWire()); }) as never,
      claudeTransportFor: () => ({ send: async () => { sent += 1; throw new Error("offline"); } }) as never,
    });
  return { make, sent: () => sent };
}

describe("C1. D1 credential format (registry that actually sends)", () => {
  const gptGood = ["sk-proj-abcDEF123_-xyz", "sk-abc", "sk-live_abc-123", "sk-svcacct-AbC_123-xyz"];
  for (const secret of gptGood) {
    it(`GPT accepts Platform-shaped '${secret}'`, () => {
      expect(() => liveShaped("gpt", secret).make()).not.toThrow();
    });
  }
  const gptBad: Array<[string, string]> = [
    ["ChatGPT JWT", "eyJhbGciOiJSUzI1NiJ9.chatgpt.sig"],
    ["browser session id", "sess-abcdefghijklmnop"],
    ["Claude API key", "sk-ant-api03-abcdefghijkl"],
    ["Claude OAuth token", "sk-ant-oat01-abcdefghijkl"],
    ["Claude admin key", "sk-ant-admin01-abcdefghijkl"],
    ["leading space", " sk-proj-abcdef"],
    ["trailing space", "sk-proj-abcdef "],
    ["trailing newline", "sk-proj-abcdef\n"],
    ["leading tab", "\tsk-proj-abcdef"],
    ["bare prefix", "sk-"],
    ["two-char body", "sk-ab"],
    ["embedded space", "sk-proj abcdef"],
    ["non-ascii body", "sk-proj-abcdéf"],
    ["Bearer-prefixed", "Bearer sk-proj-abcdef"],
    ["upper-cased prefix", "SK-PROJ-ABCDEF"],
    ["underscore prefix", "sk_proj_abcdef"],
    ["synthetic- prefix under live-shaped config", "synthetic-abcdef"],
    ["slash in body", "sk-proj-abc/def"],
    ["semicolon in body", "sk-proj-abc;def"],
  ];
  for (const [label, secret] of gptBad) {
    it(`GPT refuses ${label} before any egress, and the error never echoes it`, () => {
      const h = liveShaped("gpt", secret);
      let message = "";
      try { h.make(); } catch (e) { message = e instanceof Error ? e.message : String(e); }
      expect(message).toMatch(/OpenAI Platform API key format/);
      expect(h.sent()).toBe(0);
      if (secret.trim().length >= 6) expect(message).not.toContain(secret.trim());
    });
  }

  it("Claude accepts a Console-shaped key", () => {
    expect(() => liveShaped("claude", "sk-ant-api03-abcdefghijkl").make()).not.toThrow();
  });
  const claudeBad: Array<[string, string]> = [
    ["OAuth token", "sk-ant-oat01-abcdefghijkl"],
    ["admin key", "sk-ant-admin01-abcdefghijkl"],
    ["OpenAI key", "sk-proj-abcdefghijkl"],
    ["JWT", "eyJhbGciOiJSUzI1NiJ9.x.y"],
    ["leading space", " sk-ant-api03-abcdef"],
    ["trailing space", "sk-ant-api03-abcdef "],
    ["trailing newline", "sk-ant-api03-abcdef\n"],
    ["empty tail", "sk-ant-api03-"],
    ["embedded space", "sk-ant-api03-ab cd"],
  ];
  for (const [label, secret] of claudeBad) {
    it(`Claude refuses ${label}`, () => {
      const h = liveShaped("claude", secret);
      expect(() => h.make()).toThrow(/Claude Console API key format/);
      expect(h.sent()).toBe(0);
    });
  }

  it("direct single-provider path (assertOpenAiConfig) enforces the same guard", () => {
    const cfg = (apiKey: string) => ({ apiKey, model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1" });
    expect(() => assertOpenAiConfig(cfg("sk-proj-abcdef123"))).not.toThrow();
    for (const bad of ["eyJhbGciOiJSUzI1NiJ9.x.y", "sess-abcdef", "sk-ant-api03-abcdef", " sk-proj-abcdef", "sk-proj-abcdef\n", "totally-not-a-key", "sk-x"]) {
      expect(() => assertOpenAiConfig(cfg(bad)), bad).toThrow();
    }
  });

  it("the synthetic- exemption is offline-only: it needs an injected fetch AND allowPaidRequests=false; it never coexists with a live-shaped config", () => {
    // offline-shaped: accepted, and only the injected fetch could ever receive a request
    expect(() => liveShaped("gpt", "synthetic-abcdef", { allowPaidRequests: false, gate: false }).make()).not.toThrow();
    // same secret once paid requests are allowed: refused
    expect(() => liveShaped("gpt", "synthetic-abcdef", { allowPaidRequests: true }).make()).toThrow(/OpenAI Platform API key format/);
    // credential-shaped garbage is refused even offline-shaped
    for (const bad of ["eyJhbGciOiJSUzI1NiJ9.x.y", "sess-abcdef", "sk-ant-api03-abcdef", "plain-stub"]) {
      expect(() => liveShaped("gpt", bad, { allowPaidRequests: false, gate: false }).make(), bad).toThrow();
    }
  });
});

describe("C2. D2 model identity (OpenAI Responses path)", () => {
  const accepted = ["gpt-4o", "gpt-4o-2024-08-06", "gpt-4o-2025-12-31"];
  const refused = [
    "gpt-4o-mini", "gpt-4o-mini-2024-07-18", "gpt-4o-audio-preview", "gpt-4o-2024-08-06-preview", "gpt-4o-20240806", "gpt-4o-2024-8-6",
    "gpt-4o-2024-08-06 ", " gpt-4o", "GPT-4O", "gpt-4o-", "gpt-4o-latest", "gpt-4.1", "gpt-4oX2024-08-06", "", "gpt-4o-2024-08-06\n",
    "gpt-4o-2024-08-06-2024-08-06",
  ];
  const run = async (served: string) => {
    const h = await ready({ assignments: gptOnly("gpt-4o") });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: served }) }));
    await h.tickCitizen("gpt-a");
    const a = h.registry.accounting();
    return { closed: a.experiment.closed, hold: a.citizens["gpt-a"]!.unverifiedHoldUsd > 0, decided: h.getCitizenRuntime("gpt-a")!.pendingLlm !== undefined, h };
  };
  for (const served of accepted) {
    it(`accepts '${served}' for assigned gpt-4o`, async () => {
      const r = await run(served);
      expect({ closed: r.closed, decided: r.decided }).toEqual({ closed: false, decided: true });
    });
  }
  for (const served of refused) {
    it(`refuses ${JSON.stringify(served)} for assigned gpt-4o: closes with a hold and sends nothing further`, async () => {
      const r = await run(served);
      expect({ closed: r.closed, hold: r.hold, decided: r.decided }).toEqual({ closed: true, hold: true, decided: false });
      const before = r.h.openaiTransport.calls.length;
      await r.h.tickCitizen("gpt-a");
      expect(r.h.openaiTransport.calls.length).toBe(before);
    });
  }
  it("a regex-special assigned model name cannot widen the match (dot is literal): 'gpt-4.1' does not accept 'gpt-4x1-2025-04-14'", async () => {
    const h = await ready({ assignments: gptOnly("gpt-4.1") });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: "gpt-4x1-2025-04-14" }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });
  it("Claude path: any model other than the exact assigned id fails closed with a hold", async () => {
    for (const served of ["claude-haiku-5-5-20260101", "claude-sonnet-5-5", "claude-haiku-5-5 "]) {
      const h = await ready();
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ model: served }) }));
      await h.tickCitizen("claude-a");
      const a = h.registry.accounting();
      expect({ served, closed: a.experiment.closed, hold: a.citizens["claude-a"]!.unverifiedHoldUsd > 0 }).toEqual({ served, closed: true, hold: true });
    }
  });
});

describe("C3. B1/B2 usage integrity (OpenAI)", () => {
  const usage = (over: Record<string, unknown>) => ({ input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 550, ...over });
  const outcome = async (u: Record<string, unknown>) => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: u }) }));
    await h.tickCitizen("gpt-a");
    const a = h.registry.accounting();
    return { closed: a.experiment.closed, hold: a.citizens["gpt-a"]!.unverifiedHoldUsd > 0, decided: h.getCitizenRuntime("gpt-a")!.pendingLlm !== undefined };
  };
  const FAIL_CLOSED = { closed: true, hold: true, decided: false };
  const OK = { closed: false, hold: false, decided: true };
  const bad: Array<[string, Record<string, unknown>]> = [
    ["cached > input", usage({ input_tokens_details: { cached_tokens: 501 } })],
    ["reasoning > output", usage({ output_tokens_details: { reasoning_tokens: 51 } })],
    ["negative cached", usage({ input_tokens_details: { cached_tokens: -1 } })],
    ["negative reasoning", usage({ output_tokens_details: { reasoning_tokens: -1 } })],
    ["fractional cached", usage({ input_tokens_details: { cached_tokens: 1.5 } })],
    ["fractional reasoning", usage({ output_tokens_details: { reasoning_tokens: 0.5 } })],
    ["string cached", usage({ input_tokens_details: { cached_tokens: "5" } })],
    ["string reasoning", usage({ output_tokens_details: { reasoning_tokens: "5" } })],
    ["unsafe-integer cached", usage({ input_tokens_details: { cached_tokens: 2 ** 60 } })],
    ["boolean reasoning", usage({ output_tokens_details: { reasoning_tokens: true } })],
    ["object cached", usage({ input_tokens_details: { cached_tokens: {} } })],
  ];
  for (const [label, u] of bad) {
    it(`${label}: fail closed with a hold, no decision`, async () => {
      expect(await outcome(u)).toEqual(FAIL_CLOSED);
    });
  }
  const good: Array<[string, Record<string, unknown>]> = [
    ["cached == input, reasoning == output (boundary)", usage({ input_tokens_details: { cached_tokens: 500 }, output_tokens_details: { reasoning_tokens: 50 } })],
    ["details blocks absent", { input_tokens: 500, output_tokens: 50, total_tokens: 550 }],
    ["null details fields", usage({ input_tokens_details: { cached_tokens: null }, output_tokens_details: { reasoning_tokens: null } })],
    ["zero everywhere", usage({ input_tokens: 1, output_tokens: 1, total_tokens: 2 })],
  ];
  for (const [label, u] of good) {
    it(`control, ${label}: accepted`, async () => {
      expect(await outcome(u)).toEqual(OK);
    });
  }
});

describe("C4. B3 restart reconciliation (single-file JSON store, citizen records + envelope)", () => {
  const spend = async (store: ReturnType<typeof createJsonFileCitizenSessionStore>, runId = "r4-A") => {
    const h = await ready({ runId, sessionStore: store });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    const snap = h.registry.accounting();
    await h.stop();
    return snap;
  };
  const edit = (file: string, f: (all: Record<string, { account: Record<string, number> } & Record<string, unknown>>) => void) => { const all = JSON.parse(readFileSync(file, "utf8")); f(all); writeFileSync(file, JSON.stringify(all)); };
  const restart = async (file: string, runId = "r4-B", extra: Record<string, unknown> = {}) => {
    try { return { refused: false as const, h: await ready({ runId, sessionStore: createJsonFileCitizenSessionStore(file), ...extra }) }; }
    catch (e) { return { refused: true as const, message: e instanceof Error ? e.message : String(e) }; }
  };

  it("control: an untouched restart under a different run id carries both citizens' spend and request count", async () => {
    const file = join(tmp(), "s.json");
    const before = await spend(createJsonFileCitizenSessionStore(file));
    const r = await restart(file);
    expect(r.refused).toBe(false);
    if (!r.refused) {
      const after = r.h.registry.accounting().experiment;
      expect(after.requestsUsed).toBe(before.experiment.requestsUsed);
      expect(after.spendUsd).toBeCloseTo(before.experiment.spendUsd, 12);
    }
  });
  for (const id of ["gpt-a", "claude-a"]) {
    it(`B3: ${id}'s record lost while the envelope shows spend -> startup refuses`, async () => {
      const file = join(tmp(), "s.json");
      await spend(createJsonFileCitizenSessionStore(file));
      edit(file, (all) => { delete all[id]; });
      const r = await restart(file);
      expect(r.refused).toBe(true);
      if (r.refused) expect(r.message).toMatch(/no record|lost account history|inconsistent/);
    });
    it(`B3: ${id}'s stored request count zeroed (record present, understated) -> startup refuses`, async () => {
      const file = join(tmp(), "s.json");
      await spend(createJsonFileCitizenSessionStore(file));
      edit(file, (all) => { all[id].account.requests = 0; });
      expect((await restart(file)).refused).toBe(true);
    });
    it(`B3: ${id}'s stored spend zeroed (record present, understated) -> startup refuses`, async () => {
      const file = join(tmp(), "s.json");
      await spend(createJsonFileCitizenSessionStore(file));
      edit(file, (all) => { all[id].account.estimatedSpendUsd = 0; });
      expect((await restart(file)).refused).toBe(true);
    });
  }
  it("B3: roster shrunk to one citizen while the other's spend is still in the envelope -> startup refuses (spend cannot be dropped by changing the roster)", async () => {
    const file = join(tmp(), "s.json");
    await spend(createJsonFileCitizenSessionStore(file));
    const r = await restart(file, "r4-B", { assignments: DEFAULT_1V1_ASSIGNMENTS.filter((a) => a.family === "gpt") });
    expect(r.refused).toBe(true);
  });
  it("control: the envelope deleted but both citizen records intact -> totals are rebuilt from the citizens, not reset", async () => {
    const file = join(tmp(), "s.json");
    const before = await spend(createJsonFileCitizenSessionStore(file));
    edit(file, (all) => { delete all.__envelope__; });
    const r = await restart(file);
    expect(r.refused).toBe(false);
    if (!r.refused) expect(r.h.registry.accounting().experiment.requestsUsed).toBe(before.experiment.requestsUsed);
  });
  it("control: citizens' sums ABOVE the envelope (envelope write lagged a crash) -> starts and carries the larger citizen totals", async () => {
    const file = join(tmp(), "s.json");
    const before = await spend(createJsonFileCitizenSessionStore(file));
    edit(file, (all) => { all.__envelope__.requestsUsed = 0; all.__envelope__.spendUsd = 0; });
    const r = await restart(file);
    expect(r.refused).toBe(false);
    if (!r.refused) expect(r.h.registry.accounting().experiment.requestsUsed).toBe(before.experiment.requestsUsed);
  });
  it("control: truncated / corrupt file -> startup refuses (never starts at zero)", async () => {
    const file = join(tmp(), "s.json");
    await spend(createJsonFileCitizenSessionStore(file));
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 40));
    expect((await restart(file)).refused).toBe(true);
  });
  it("control: a closure recorded in the envelope survives a different-run-id restart and no request leaves", async () => {
    const file = join(tmp(), "s.json");
    {
      const h = await ready({ runId: "r4-A", sessionStore: createJsonFileCitizenSessionStore(file) });
      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: null }) })); // unknown usage -> closes
      await h.tickCitizen("gpt-a");
      expect(h.registry.accounting().experiment.closed).toBe(true);
      await h.stop();
    }
    const r = await restart(file);
    expect(r.refused).toBe(false);
    if (!r.refused) {
      r.h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
      r.h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await r.h.tickBoth();
      expect(r.h.openaiTransport.calls.length + r.h.claudeTransport.calls.length).toBe(0);
    }
  });
});

describe("R. [RESIDUAL] hardening gaps found by reading the code (desired behaviour; red = open residual, not a regression of a claimed fix)", () => {
  it("[RESIDUAL R1] OpenAI path: a 200 response with NO 'model' field cannot prove which model served it -> should fail closed like the Claude path", async () => {
    const h = await ready({ assignments: gptOnly("gpt-4o") });
    const wire = JSON.parse(openaiWire({ model: "gpt-4o" })) as Record<string, unknown>;
    delete wire.model;
    h.openaiTransport.setResponder(() => ({ rawBody: JSON.stringify(wire) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });
  it("[RESIDUAL R1b] OpenAI path: a non-string 'model' (number/object) should fail closed", async () => {
    for (const model of [42, { name: "gpt-4o" }, null]) {
      const h = await ready({ assignments: gptOnly("gpt-4o") });
      const wire = JSON.parse(openaiWire({ model: "gpt-4o" })) as Record<string, unknown>;
      wire.model = model;
      h.openaiTransport.setResponder(() => ({ rawBody: JSON.stringify(wire) }));
      await h.tickCitizen("gpt-a");
      expect(h.registry.accounting().experiment.closed, JSON.stringify(model)).toBe(true);
    }
  });
  it("[RESIDUAL R2] OpenAI path: a calendar-impossible snapshot suffix (month 99) should not count as a dated snapshot", async () => {
    const h = await ready({ assignments: gptOnly("gpt-4o") });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: "gpt-4o-2024-99-99" }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });
  it("[RESIDUAL R3] chat-completions style aliases (prompt_tokens/completion_tokens) accepted by readUsage must get the same subset checks", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({
      rawBody: openaiWire({ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 9000 }, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 5000 }, total_tokens: 120 } }),
    }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
  });
  it("[RESIDUAL R4] B3: envelope heldUsd above the sum of citizens' holds should be refused on restart (hold cannot be shed by editing citizen records)", async () => {
    const file = join(tmp(), "s.json");
    {
      const h = await ready({ runId: "r4-A", sessionStore: createJsonFileCitizenSessionStore(file) });
      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await h.tickBoth();
      await h.stop();
    }
    const all = JSON.parse(readFileSync(file, "utf8"));
    all.__envelope__.heldUsd = 0.5;
    writeFileSync(file, JSON.stringify(all));
    let refused = false;
    let held = 0;
    try { held = (await ready({ runId: "r4-B", sessionStore: createJsonFileCitizenSessionStore(file) })).registry.accounting().experiment.heldUsd; } catch { refused = true; }
    expect({ refusedOrCarried: refused || held >= 0.5 }).toEqual({ refusedOrCarried: true });
  });
  it("[RESIDUAL R5] B3: deleting the envelope AND one citizen's record together leaves nothing to reconcile against; documented limit (expected to start)", async () => {
    const file = join(tmp(), "s.json");
    {
      const h = await ready({ runId: "r4-A", sessionStore: createJsonFileCitizenSessionStore(file) });
      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await h.tickBoth();
      await h.stop();
    }
    const all = JSON.parse(readFileSync(file, "utf8"));
    delete all.__envelope__;
    delete all["gpt-a"];
    writeFileSync(file, JSON.stringify(all));
    const h = await ready({ runId: "r4-B", sessionStore: createJsonFileCitizenSessionStore(file) });
    // Characterisation (passes): the registry starts and the lost citizen is at zero. Anyone relying on B3 must also protect the file itself.
    expect(h.registry.accounting().citizens["gpt-a"]!.requests).toBe(0);
  });
});
