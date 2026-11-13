// QA Round 9: NEW adversarial controls against Codex's #173 repair (9b76a5b8). They do not reuse the old characterization tests as proof; they attack the repaired contract itself:
// exactly ONE physical record (terminal event XOR pending receipt) per transferId on every path, trusted runtime correlation on normal events, shutdown/replay, and persistence faults.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type SimEvent } from "../../../packages/shared/src/index.js";
import { createActionBoundary } from "../../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { SettlementRuntime } from "../../../packages/agent-core/src/settlement-runtime.js";
import { loadConfig } from "../../../packages/shared/src/index.js";
import { AgentManager } from "../../../packages/agent-core/src/manager.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";
import { installInstantNavigation, offlineBody, sleep } from "../../v103/support/offline-body.js";
import { homeRig } from "../../v103/support/home.js";

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());
type Seen = { type: string; at: number; payload?: unknown };
const P = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>;
const PHYSICAL = (e: Seen) => e.type === "ItemDeposited" || e.type === "ItemWithdrawn" || (e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation");

interface Knobs { dir: "withdraw" | "deposit"; lagMs?: number; neverMoves?: boolean; rejectAfterClick?: boolean; closeThrows?: boolean; viewsThrow?: boolean; groundPickup?: boolean; confirmMs?: number }
function build(k: Knobs) {
  const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: k.dir === "withdraw" ? 4 : 0, carry: k.dir === "deposit" ? 4 : 0, windowMs: 20 });
  const st = { stock: k.dir === "withdraw" ? 4 : 0, clicked: false, moved: false }; const bot = h.r.bot as any;
  const apply = (n: number) => { if (k.neverMoves) return; st.moved = true; if (k.dir === "withdraw") { st.stock -= n; bot.give("cobblestone", n + (k.groundPickup ? 1 : 0)); } else { st.stock += n; const s = bot.slots.find((i: any) => i?.name === "cobblestone"); if (s) s.count -= n; } };
  const op = async (n: number) => { bot._client.write("window_click"); st.clicked = true; await sleep(k.confirmMs ?? 60); if (k.rejectAfterClick) { setTimeout(() => apply(n), k.lagMs ?? 100); throw new Error("window closed"); } if (k.lagMs) setTimeout(() => apply(n), k.lagMs); else apply(n); };
  bot.openContainer = async () => ({ containerItems: () => { if (k.viewsThrow && st.clicked) throw new Error("view down"); return st.stock > 0 || k.dir === "deposit" ? [{ name: "cobblestone", count: st.stock, type: 4 }] : []; }, withdraw: (_t: number, _m: null, n: number) => op(n), deposit: (_t: number, _m: null, n: number) => op(n), close() { if (k.closeThrows && st.clicked) throw new Error("close failed"); } });
  const task = `${k.dir}_personal`, action = k.dir === "withdraw" ? "withdrawItems" : "depositItems";
  return { h, st, bot, aborted: (t = 35) => h.runAborted(task, action, t, "cobblestone", 1), plain: (d = 20_000) => h.run(task, action, d, "cobblestone", 1) };
}

describe("exactly one physical record per transferId, on every path", () => {
  const variants: Array<[string, Knobs]> = [
    ["lag 0", {}], ["lag 150", { lagMs: 150 }], ["lag 1500", { lagMs: 1500 }], ["lag 3200", { lagMs: 3200 }], ["never moves", { neverMoves: true }], ["reject after click", { rejectAfterClick: true, lagMs: 100 }],
    ["close throws", { closeThrows: true }], ["views throw", { viewsThrow: true, lagMs: 100 }], ["ground pickup mismatch", { groundPickup: true }],
  ] as never;
  for (const dir of ["withdraw", "deposit"] as const) for (const [name, v] of variants) for (const mode of ["plain", "abort35"] as const) {
    it(`${dir} / ${name} / ${mode}: every transferId has exactly one physical record, none without a transferId, no terminal after a non-success, conserved, counts null or positive (never 0)`, async () => {
      if (name === "ground pickup mismatch" && dir === "deposit") return;
      const x = build({ dir, ...v }); const r = mode === "plain" ? await x.plain() : await x.aborted(); await sleep(((v as Knobs).lagMs ?? 0) + 3_200);
      const phys = x.h.seen.filter(PHYSICAL); const byId = new Map<string, Seen[]>();
      for (const e of phys) { const id = P(e).transferId as string | undefined; expect(typeof id, `${e.type} without transferId`).toBe("string"); byId.set(id!, [...(byId.get(id!) ?? []), e]); }
      for (const [id, evs] of byId) expect(evs.map((e) => e.type), `transferId ${id}`).toHaveLength(1);
      if (!r.success) expect(phys.filter((e) => e.type !== "SystemIncident")).toEqual([]);
      if (r.success) expect(phys.filter((e) => e.type !== "SystemIncident")).toHaveLength(1);
      for (const e of phys.filter((e) => e.type === "SystemIncident")) { const c = P(e).count; expect(c === null || (typeof c === "number" && c > 0), `count ${String(c)}`).toBe(true); }
      expect(x.bot.count("cobblestone") + x.st.stock).toBe(name === "ground pickup mismatch" ? 5 : 4);   // the harness adds one ground-picked item in that variant
      if (x.st.moved) expect(phys.length, "movement happened: it must be recorded").toBeGreaterThanOrEqual(1);
    }, 40_000);
  }
});

describe("a throwing event listener cannot make one transfer produce two records", () => {
  it("withdraw: a listener that throws on ItemWithdrawn does not add a pending receipt for the same transferId", async () => {
    const x = build({ dir: "withdraw", lagMs: 0 }); x.h.bus.on((e: SimEvent) => { if (e.type === "ItemWithdrawn") throw new Error("listener fault"); });
    await x.plain().catch(() => undefined); await sleep(300);
    const ids = new Map<string, number>(); for (const e of x.h.seen.filter(PHYSICAL)) { const id = String(P(e).transferId); ids.set(id, (ids.get(id) ?? 0) + 1); }
    for (const [id, n] of ids) expect(n, id).toBe(1);
  }, 30_000);
});

describe("trusted runtime correlation on the normal physical events", () => {
  for (const dir of ["withdraw", "deposit"] as const) it(`${dir}: the terminal event carries the ActionStarted actionId, the ctx runId and citizenId, a per-operation transferId; a model plan cannot supply them`, async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: dir === "withdraw" ? 4 : 0, carry: dir === "deposit" ? 4 : 0, windowMs: 1 });
    const plan = { action: dir === "deposit" ? "depositItems" : "withdrawItems", task: `${dir}_personal`, source: "planner", reason: "qa", item: "cobblestone", count: 2, actionId: "plan-action", transferId: "plan-transfer", runId: "plan-run", citizenId: "someone-else" } as never;
    const ctx: any = { body: h.r.body, bot: h.r.bot as never, events: h.bus, citizenId: h.r.id, runId: "run-R9", timeoutMs: 22_000 };
    const res = await createActionBoundary(() => h.r.bot._client).run("x", (signal) => executePlan({ ...ctx, signal }, plan, h.r.store, h.bus, new SettlementRuntime()), { timeoutMs: 10_000 }); await sleep(80);
    expect(res.success).toBe(true); const start = P(h.seen.find((e) => e.type === "ActionStarted")!); const ev = P(h.seen.find((e) => e.type === (dir === "deposit" ? "ItemDeposited" : "ItemWithdrawn"))!);
    expect(ev.actionId).toBe(start.actionId); expect(ev.actionId).not.toBe("plan-action"); expect(ev.runId).toBe("run-R9"); expect(ev.citizenId).toBe(h.r.id); expect(String(ev.transferId)).toMatch(/^[a-f0-9-]{36}$/); expect(ev.transferId).not.toBe("plan-transfer");
    expect(ev.item).toBe("cobblestone"); expect(ev.count).toBeGreaterThan(0);
  }, 30_000);
  it("a multi-item deposit command gives each physical operation its own transferId under one actionId", async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: 0, carry: 4, windowMs: 1 });
    await h.run("deposit_personal", "depositItems", 10_000, "cobblestone", 2); await sleep(80);
    const ev = h.seen.filter((e) => e.type === "ItemDeposited"); const ids = ev.map((e) => P(e).transferId); expect(new Set(ids).size).toBe(ids.length); expect(new Set(ev.map((e) => P(e).actionId)).size).toBe(1);
  }, 30_000);
});

describe("shutdown and replay through the real manager", () => {
  function managerRig() {
    const id = "citizen_atlas"; const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false" });
    const store = new CivilizationStore(":memory:"); store.upsertCitizen({ id, name: "Atlas", minecraftUsername: "Atlas", createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
    const manager = new AgentManager(config, store); const body = offlineBody("Atlas", id); const bot = body.fake; (body as unknown as { events: unknown }).events = manager.events;
    Object.assign(bot, { players: {}, time: { timeOfDay: 1000, isDay: true }, isRaining: false, spawnPoint: { x: 0, y: 64, z: 0 } }); bot.emit("spawn");
    const citizen: any = { record: store.getCitizen(id)!, body, busy: false, lastLlmAt: 0, lastChatAt: 0 }; manager["citizens"].set(id, citizen);
    const st = store.getSettlement(); st.storage = { x: 4, y: 64, z: 4 }; st.storageContents = { bread: 4 }; store.saveSettlement(st); (bot as any).blocks.set("4,64,4", { name: "chest" });
    const shared = { stock: 4 }; (bot as any).openContainer = async () => ({ containerItems: () => (shared.stock > 0 ? [{ name: "bread", count: shared.stock, type: 7 }] : []), withdraw: async (_t: number, _m: null, n: number) => { (bot as any)._client.write("window_click"); await sleep(60); setTimeout(() => { shared.stock -= n; (bot as any).give("bread", n); }, 1_500); }, deposit: async () => undefined, close() {} });
    return { id, store, manager, bot, shared };
  }
  async function abandoned(r: ReturnType<typeof managerRig>) {
    const bus = r.manager.events as unknown as EventBus; const ac = new AbortController(); setTimeout(() => ac.abort(), 35);
    const plan = { action: "withdrawItems", task: "withdraw_food", source: "planner", reason: "qa", target: "chest", item: "bread", count: 1 } as never;
    return createActionBoundary(() => r.bot._client).run("withdrawItems", (signal) => executePlan({ body: r.manager["citizens"].get(r.id).body, bot: r.bot as never, events: bus, citizenId: r.id, timeoutMs: 22_000, signal, runId: "run-R9" } as never, plan, r.store, bus, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
  }
  it("stop() called twice (concurrently and again later) while the observation is in flight: the receipt is persisted exactly once", async () => {
    const r = managerRig(); const appended: SimEvent[] = []; const orig = r.store.appendEvent.bind(r.store); (r.store as any).appendEvent = (e: SimEvent) => { appended.push(e); return orig(e); };
    await abandoned(r); const a = r.manager.stop(); const b = r.manager.stop(); await Promise.all([a, b]); await r.manager.stop(); await sleep(500);
    const rec = appended.filter((e) => e.type === "SystemIncident" && (e.payload as Record<string, unknown>).kind === "AbandonedTransferObservation"); expect(rec).toHaveLength(1);
    expect(new Set(rec.map((e) => (e.payload as Record<string, unknown>).transferId)).size).toBe(1);
  }, 40_000);
  it("a store write fault while persisting the receipt is surfaced, not silent (the receipt must remain observable on the bus and a fault must be reported)", async () => {
    const r = managerRig(); const warns: string[] = []; const w = console.warn; const e2 = console.error; console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); }; console.error = (...a: unknown[]) => { warns.push(a.join(" ")); };
    const emitted: SimEvent[] = []; (r.manager.events as unknown as EventBus).on((e) => emitted.push(e));
    const orig = r.store.appendEvent.bind(r.store); (r.store as any).appendEvent = (e: SimEvent) => { if (e.type === "SystemIncident") throw new Error("disk full"); return orig(e); };
    try { await abandoned(r); await sleep(3_500); } finally { console.warn = w; console.error = e2; }
    expect(emitted.filter((e) => e.type === "SystemIncident" && (e.payload as Record<string, unknown>).kind === "AbandonedTransferObservation")).toHaveLength(1);
    expect(warns.join("\n"), "a failed write of a PENDING physical receipt must leave a log trace").toMatch(/disk full|write|appendEvent|incomplete|skipped/i);
  }, 40_000);
});
