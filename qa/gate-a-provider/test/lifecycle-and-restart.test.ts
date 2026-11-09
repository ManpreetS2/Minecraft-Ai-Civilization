import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createJsonFileCitizenSessionStore } from "@civ/cognition/routing";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, cost, DECISION, emit, expect, GPT4O_MINI, HAIKU_55, install, makeHarness, openaiWire, ready, sleep, until, withTimeout } from "./support.js";

install();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-qa-")); dirs.push(d); return d; };

describe("stale replies after death, disconnect and kick (production event path)", () => {
  it("death: a late reply is discarded BUT STILL BILLED; no decision is applied or recorded", async () => {
    const h = await ready({ assignments: withTimeout(30_000) });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    h.openaiTransport.setResponder(async () => { await gate; return { rawBody: openaiWire({ usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, total_tokens: 550 } }) }; });
    await h.tickCitizenOnly("gpt-a");
    await until(() => h.openaiTransport.calls.length === 1, 3000, "request sent");
    emit(h, "CitizenBodyDied", "gpt-a", { reason: "lava" });
    release();
    await until(() => !h.getCitizenRuntime("gpt-a")?.llmBusy, 3000, "settled");
    const rt = h.getCitizenRuntime("gpt-a")!;
    expect(rt.pendingLlm).toBeUndefined();
    expect(h.decisions().filter((d) => d.citizenId === "gpt-a")).toHaveLength(0);
    const acct = h.registry.accounting().citizens["gpt-a"]!;
    expect(acct.inputTokens).toBe(500); // the provider billed the call even though the citizen died; the ledger must say so
    expect(acct.estimatedSpendUsd).toBeCloseTo(cost(GPT4O_MINI, 500, 50), 9);
    expect(acct.reservedUsd).toBe(0);
    const ev = h.registry.evidenceLog().filter((e) => e.citizenId === "gpt-a");
    expect(ev.map((e) => e.outcome)).toEqual(["stale"]);
    expect(ev[0]!.inputTokens).toBe(500);
    expect(h.registry.accounting().experiment.requestsUsed).toBe(1);
  });

  it("disconnect: in-flight reply discarded + billed; suspended citizen makes NO provider request; CitizenSpawned resumes it", async () => {
    const h = await ready({ assignments: withTimeout(30_000) });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    h.claudeTransport.setResponder(async () => { await gate; return { rawBody: claudeWire({ usage: { input_tokens: 400, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }; });
    await h.tickCitizenOnly("claude-a");
    await until(() => h.claudeTransport.calls.length === 1, 3000, "request sent");
    emit(h, "CitizenDisconnected", "claude-a", { reason: "socket closed" });
    release();
    await until(() => !h.getCitizenRuntime("claude-a")?.llmBusy, 3000, "settled");
    expect(h.getCitizenRuntime("claude-a")!.pendingLlm).toBeUndefined();
    expect(h.decisions().filter((d) => d.citizenId === "claude-a")).toHaveLength(0);
    const acct = h.registry.accounting().citizens["claude-a"]!;
    expect(acct.estimatedSpendUsd).toBeCloseTo(cost(HAIKU_55, 400, 40), 9);

    // While suspended, a tick must not reach the network or spend a request.
    const before = h.registry.accounting().experiment.requestsUsed;
    await h.tickCitizen("claude-a");
    expect(h.claudeTransport.calls).toHaveLength(1);
    expect(h.registry.accounting().experiment.requestsUsed).toBe(before);
    expect(h.skips().some((s) => /suspended/i.test(s))).toBe(true);

    // Reconnect: the same session, identity and accounting continue.
    const sessionBefore = h.registry.providerFor("claude-a").sessionId;
    emit(h, "CitizenSpawned", "claude-a");
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ text: DECISION("explore") }) }));
    await h.tickCitizen("claude-a");
    expect(h.claudeTransport.calls).toHaveLength(2);
    expect(h.getCitizenRuntime("claude-a")!.pendingLlm?.goal).toBe("explore");
    expect(h.registry.providerFor("claude-a").sessionId).toBe(sessionBefore);
  });

  it("kick is handled like a disconnect (suspend, then resume on spawn)", async () => {
    const h = await ready();
    emit(h, "CitizenKicked", "gpt-a", { reason: "kicked" });
    await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls).toHaveLength(0);
    emit(h, "CitizenSpawned", "gpt-a");
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls).toHaveLength(1);
  });

  it("disconnecting one citizen never suspends or cancels the other", async () => {
    const h = await ready({ assignments: withTimeout(30_000) });
    h.claudeTransport.setResponder(() => ({ hang: true }));
    await h.tickCitizenOnly("claude-a");
    await until(() => h.claudeTransport.calls.length === 1);
    emit(h, "CitizenDisconnected", "gpt-a", { reason: "x" });
    expect(h.getCitizenRuntime("claude-a")!.llmBusy).toBe(true); // Claude's request is untouched
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    emit(h, "CitizenSpawned", "gpt-a");
    await h.tickCitizenOnly("gpt-a");
    await until(() => h.getCitizenRuntime("gpt-a")?.pendingLlm !== undefined);
    expect(h.getCitizenRuntime("claude-a")!.llmBusy).toBe(true);
    h.registry.providerFor("claude-a").cancel();
  });

  it("ZOMBIE request: a reply that ignores cancellation cannot overlap a new decision and cannot steer the citizen; the NEXT decision still applies", async () => {
    const h = await ready({ assignments: withTimeout(30_000) });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    h.openaiTransport.setResponder(async () => { n += 1; if (n === 1) { await gate; return { rawBody: openaiWire({ text: DECISION("explore", "OLD LIFE") }) }; } return { rawBody: openaiWire({ text: DECISION("gather_wood", "NEW LIFE") }) }; });
    await h.tickCitizenOnly("gpt-a");
    await until(() => h.openaiTransport.calls.length === 1);
    emit(h, "CitizenBodyDied", "gpt-a", { reason: "zombie" });
    emit(h, "CitizenRespawned", "gpt-a", {});
    // Old request still unresolved: a tick must NOT start a second concurrent request for the same citizen.
    await h.tickCitizenOnly("gpt-a");
    await sleep(60);
    expect(h.openaiTransport.calls).toHaveLength(1);
    release();
    await until(() => !h.getCitizenRuntime("gpt-a")?.llmBusy);
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined(); // OLD LIFE was discarded
    await h.tickCitizen("gpt-a");
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm?.reason).toBe("NEW LIFE");
    expect(h.decisions().map((d) => d.reason)).toEqual(["NEW LIFE"]);
  });

  for (const family of ["gpt", "claude"] as const) {
    it(`${family}: cancellation that IS honoured by the transport leaves a billable-unknown HOLD (not a refund, not spend)`, async () => {
      const h = await ready({ assignments: withTimeout(30_000) });
      const id = family === "gpt" ? "gpt-a" : "claude-a";
      (family === "gpt" ? h.openaiTransport : h.claudeTransport).setResponder(() => ({ hang: true }));
      await h.tickCitizenOnly(id);
      await until(() => (family === "gpt" ? h.openaiTransport : h.claudeTransport).calls.length === 1);
      emit(h, "CitizenBodyDied", id, { reason: "abort mid-flight" });
      await until(() => !h.getCitizenRuntime(id)?.llmBusy);
      const acct = h.registry.accounting().citizens[id]!;
      expect(acct.unverifiedHoldUsd).toBeGreaterThan(0); // the request left the process; the provider may have billed it
      expect(acct.reservedUsd).toBe(0);
      expect(acct.estimatedSpendUsd).toBe(0);
      expect(h.registry.accounting().experiment.heldUsd).toBeCloseTo(acct.unverifiedHoldUsd, 12);
      expect(h.registry.accounting().experiment.inFlight).toBe(0);
    });
  }
});

describe("independent memory and restart state", () => {
  it("restart with the SAME run id restores identity, spend, request count and holds for BOTH citizens", async () => {
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const h1 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions), databasePath: join(dir, "db.sqlite") });
    h1.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: { input_tokens: 700, output_tokens: 70 } }) }));
    h1.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 900, output_tokens: 90, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
    await h1.tickBoth();
    const ids1 = { g: h1.registry.providerFor("gpt-a").sessionId, c: h1.registry.providerFor("claude-a").sessionId };
    const acc1 = h1.registry.accounting();
    await h1.stop();

    const h2 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions), databasePath: join(dir, "db.sqlite") });
    expect(h2.registry.providerFor("gpt-a").sessionId).toBe(ids1.g);
    expect(h2.registry.providerFor("claude-a").sessionId).toBe(ids1.c);
    expect(ids1.g).not.toBe(ids1.c);
    const acc2 = h2.registry.accounting();
    expect(acc2.citizens["gpt-a"]).toEqual(acc1.citizens["gpt-a"]);
    expect(acc2.citizens["claude-a"]).toEqual(acc1.citizens["claude-a"]);
    expect(acc2.experiment.requestsUsed).toBe(acc1.experiment.requestsUsed);
    expect(acc2.experiment.spendUsd).toBeCloseTo(acc1.experiment.spendUsd, 12);
  });

  it("CRASH mid-request: the persisted in-flight reservation becomes an unverified hold after restart, and the request count survives", async () => {
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const crash = join(dir, "crash-snapshot.json");
    const h1 = await ready({ assignments: withTimeout(30_000), sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h1.openaiTransport.setResponder(() => ({ hang: true }));
    await h1.tickCitizenOnly("gpt-a");
    await until(() => h1.openaiTransport.calls.length === 1);
    copyFileSync(sessions, crash); // what a power cut at this instant would leave on disk
    const inFlight = (JSON.parse(readFileSync(crash, "utf8")) as Record<string, { account: { requests: number; reservedUsd: number } }>)["gpt-a"]!.account;
    expect(inFlight.requests).toBe(1);
    expect(inFlight.reservedUsd).toBeGreaterThan(0);
    h1.registry.providerFor("gpt-a").cancel();

    const h2 = await ready({ sessionStore: createJsonFileCitizenSessionStore(crash) });
    const a = h2.registry.accounting();
    expect(a.citizens["gpt-a"]!.reservedUsd).toBe(0);
    expect(a.citizens["gpt-a"]!.unverifiedHoldUsd).toBeCloseTo(inFlight.reservedUsd, 12);
    expect(a.experiment.requestsUsed).toBe(1);
    expect(a.experiment.heldUsd).toBeGreaterThan(0);
  });

  it("a budget CLOSURE (unknown usage) survives restart: no request is sent after the process comes back", async () => {
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const h1 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h1.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: null }) }));
    await h1.tickCitizen("gpt-a");
    expect(h1.registry.accounting().experiment.closed).toBe(true);
    await h1.stop();
    const h2 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h2.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h2.tickCitizen("claude-a");
    expect(h2.claudeTransport.calls).toHaveLength(0);
    expect(h2.registry.accounting().experiment.closed).toBe(true);
  });

  it("changing a citizen's model between restarts is refused (a silent change would corrupt the experiment)", async () => {
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const h1 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions) });
    await h1.stop();
    const swapped = DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "gpt-a" ? { ...a, model: "gpt-4.1-mini" } : a));
    expect(() => makeHarness({ sessionStore: createJsonFileCitizenSessionStore(sessions), assignments: swapped })).toThrow(/refusing to continue/);
  });

  it("a CORRUPT session file fails closed (construction throws) instead of silently resetting spend to zero", async () => {
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const h1 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions) });
    await h1.stop();
    writeFileSync(sessions, '{"gpt-a": {"truncated');
    expect(() => makeHarness({ sessionStore: createJsonFileCitizenSessionStore(sessions) })).toThrow();
  });

  it("[CHARACTERISATION - operational risk] restarting under a DIFFERENT run id silently resets spend, request count and holds to zero", async () => {
    // The operator checklist tells the operator to create the run id with $(date ...): every new shell would be a new run id.
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const h1 = await ready({ runId: "live-1v1-trial-20261109-100000", sessionStore: createJsonFileCitizenSessionStore(sessions) });
    h1.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: { input_tokens: 5000, output_tokens: 500 } }) }));
    await h1.tickCitizen("gpt-a");
    expect(h1.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBeGreaterThan(0);
    await h1.stop();
    const h2 = await ready({ runId: "live-1v1-trial-20261109-100500", sessionStore: createJsonFileCitizenSessionStore(sessions) });
    const a = h2.registry.accounting();
    expect(a.citizens["gpt-a"]!.estimatedSpendUsd).toBe(0);
    expect(a.citizens["gpt-a"]!.requests).toBe(0);
    expect(a.experiment.requestsUsed).toBe(0);
    expect(a.experiment.spendUsd).toBe(0);
  });

  it("memory stays per citizen across a restart in BOTH directions (GPT's never reaches Claude, Claude's never reaches GPT)", async () => {
    const { createEvent } = await import("@civ/shared");
    const dir = tmp();
    const sessions = join(dir, "sessions.json");
    const db = join(dir, "db.sqlite");
    const h1 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions), databasePath: db });
    const G = "GPT_ONLY_RESTART_MEMORY_Q1";
    const C = "CLAUDE_ONLY_RESTART_MEMORY_Q2";
    for (const [id, text] of [["gpt-a", G], ["claude-a", C]] as const) {
      const ev = createEvent("TaskCompleted", { summary: text, visibility: { class: "actor_private" } }, id);
      h1.store.appendEvent(ev);
      h1.store.addMemory({ id: `m-${id}`, citizenId: id, kind: "episodic", content: text, importance: 1, createdAt: new Date().toISOString() }, { sourceEventId: ev.id });
    }
    await h1.stop();
    const h2 = await ready({ sessionStore: createJsonFileCitizenSessionStore(sessions), databasePath: db });
    await h2.tickBoth();
    const g = JSON.stringify(h2.openaiTransport.calls[0]!.body);
    const c = JSON.stringify(h2.claudeTransport.calls[0]!.body);
    expect(g).toContain(G); expect(g).not.toContain(C);
    expect(c).toContain(C); expect(c).not.toContain(G);
  });
});
