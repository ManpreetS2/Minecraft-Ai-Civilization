/* eslint-disable @typescript-eslint/no-explicit-any */
// Claude 2 independent overlay for #173 9b76a5b8: shutdown drain/timeout, executor ownership, mixed success+pending, duplicates. Offline only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type SimEvent, loadConfig } from "../../packages/shared/src/index.js";
import { createActionBoundary } from "../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../packages/agent-core/src/executor.js";
import { SettlementRuntime } from "../../packages/agent-core/src/settlement-runtime.js";
import { AgentManager } from "../../packages/agent-core/src/manager.js";
import { CivilizationStore } from "../../packages/agent-core/src/store.js";
import { installInstantNavigation, offlineBody, sleep } from "../../qa/v103/support/offline-body.js";

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());
const P = (e: SimEvent) => e.payload as Record<string, unknown>;
const isReceipt = (e: SimEvent) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation";
const isTerminal = (e: SimEvent) => e.type === "ItemWithdrawn" || e.type === "ItemDeposited";

type Knobs = { dir?: "withdraw" | "deposit"; lag: number; rejectAfterClick?: boolean; closeThrows?: boolean; skewContainer?: number };
function world(hooks: Record<string, unknown> = {}) {
  const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false" });
  const store = new CivilizationStore(":memory:");
  const manager = new AgentManager(config, store, hooks as never);
  const st = store.getSettlement(); st.storage = { x: 4, y: 64, z: 4 }; st.storageContents = { bread: 4 }; store.saveSettlement(st);
  const appended: string[] = []; const orig = store.appendEvent.bind(store); (store as any).appendEvent = (e: SimEvent) => { appended.push(e.id); return orig(e); };
  const emitted: SimEvent[] = []; (manager.events as unknown as EventBus).on((e) => emitted.push(e));
  return { config, store, manager, appended, emitted, bus: manager.events as unknown as EventBus };
}
function addCitizen(w: ReturnType<typeof world>, id: string, k: Knobs) {
  const username = id === "citizen_atlas" ? "Atlas" : id;
  w.store.upsertCitizen({ id, name: username, minecraftUsername: username, createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
  const body = offlineBody(username, id); const bot = body.fake as any;
  (body as unknown as { events: unknown }).events = w.manager.events;
  Object.assign(bot, { players: {}, time: { timeOfDay: 1000, isDay: true }, isRaining: false, spawnPoint: { x: 0, y: 64, z: 0 } }); bot.emit("spawn");
  w.manager["citizens"].set(id, { record: w.store.getCitizen(id)!, body, busy: false, lastLlmAt: 0, lastChatAt: 0 } as any);
  bot.blocks.set("4,64,4", { name: "chest" });
  const dir = k.dir ?? "withdraw"; const shared = { stock: dir === "withdraw" ? 4 : 0, moved: 0 };
  if (dir === "deposit") bot.give("bread", 4);
  const apply = (count: number) => {
    shared.moved += count;
    if (dir === "withdraw") { shared.stock -= count; bot.give("bread", count); }
    else { shared.stock += count; const s = bot.slots.find((i: any) => i?.name === "bread"); if (s) s.count -= count; }
  };
  let clicked = false;
  const click = async (_t: number, _m: null, count: number) => {
    bot._client.write("window_click"); clicked = true; await sleep(60);
    if (k.rejectAfterClick) { setTimeout(() => apply(count), k.lag); throw new Error("window closed (disconnect)"); }
    setTimeout(() => apply(count), k.lag);
  };
  bot.openContainer = async () => ({
    containerItems: () => { const n = shared.stock + (shared.moved ? (k.skewContainer ?? 0) : 0); return n > 0 || dir === "deposit" ? [{ name: "bread", count: n, type: 7 }] : []; },
    withdraw: click, deposit: click,
    close() { if (k.closeThrows && clicked) throw new Error("close failed"); },
  });
  return { id, body, bot, shared, dir };
}
function plan(dir: "withdraw" | "deposit", count = 1) {
  return { action: dir === "withdraw" ? "withdrawItems" : "depositItems", task: dir === "withdraw" ? "withdraw_food" : "deposit_items", source: "planner", reason: "qa", target: "chest", item: "bread", count } as never;
}
function run(w: ReturnType<typeof world>, c: ReturnType<typeof addCitizen>, abortAfter?: number) {
  const boundary = createActionBoundary(() => c.bot._client);
  const ac = new AbortController(); if (abortAfter !== undefined) setTimeout(() => ac.abort(), abortAfter);
  const action = c.dir === "withdraw" ? "withdrawItems" : "depositItems";
  return boundary.run(action, (signal) => executePlan({ body: c.body, bot: c.bot as never, events: w.bus, citizenId: c.id, runId: "run-c2", timeoutMs: 22_000, signal } as never, plan(c.dir, c.dir === "deposit" ? 4 : 1), w.store, w.bus, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
}

describe("C2-SHUT shutdown ownership of executor continuations", () => {
  for (const dir of ["withdraw", "deposit"] as const) {
    it(`${dir}: stop() waits for the abandoned chest continuation; receipt persisted, drain fullyDrained`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 1_500 });
      await run(w, c, 35);
      const t0 = Date.now(); await w.manager.stop(); const took = Date.now() - t0;
      const rec = w.emitted.filter(isReceipt);
      expect(rec).toHaveLength(1); expect(w.appended).toContain(rec[0]!.id);
      expect(w.manager["lastDrain"]).toMatchObject({ fullyDrained: true, timedOut: false });
      expect(took).toBeLessThan(8_000);
      await sleep(3_000); expect(w.emitted.filter(isReceipt)).toHaveLength(1);
    }, 30_000);
  }
  it("two citizens mid-observation at shutdown: both receipts persisted, distinct transferIds and actionIds", async () => {
    const w = world(); const a = addCitizen(w, "citizen_atlas", { lag: 1_500 }); const b = addCitizen(w, "citizen_bea", { lag: 1_800 });
    await Promise.all([run(w, a, 35), run(w, b, 35)]);
    await w.manager.stop();
    const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(2);
    for (const r of rec) expect(w.appended).toContain(r.id);
    expect(new Set(rec.map((r) => P(r).transferId)).size).toBe(2); expect(new Set(rec.map((r) => P(r).actionId)).size).toBe(2);
    expect(new Set(rec.map((r) => P(r).citizenId))).toEqual(new Set(["citizen_atlas", "citizen_bea"]));
  }, 30_000);
  it("drain timeout shorter than the observation: loss is reported honestly (timedOut, not fullyDrained) [limitation probe]", async () => {
    const w = world({ drainTimeoutMs: 300 }); const c = addCitizen(w, "citizen_atlas", { lag: 1_500 });
    await run(w, c, 35); await w.manager.stop(); await sleep(3_200);
    const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(1);
    expect(w.manager["lastDrain"]).toMatchObject({ timedOut: true, fullyDrained: false });
    expect(w.manager["lastDrain"].remaining).toBeGreaterThan(0);
    console.log("C2-SHUT timeout: receipt persisted?", w.appended.includes(rec[0]!.id));
  }, 30_000);
  it("executePlan on a foreign (unregistered) bus is not owned by this manager's tracker", async () => {
    const w = world(); const c = addCitizen(w, "citizen_atlas", { lag: 1_500 }); const foreign = new EventBus(50);
    const boundary = createActionBoundary(() => c.bot._client); const ac = new AbortController(); setTimeout(() => ac.abort(), 35);
    await boundary.run("withdrawItems", (signal) => executePlan({ body: c.body, bot: c.bot as never, events: foreign, citizenId: c.id, timeoutMs: 22_000, signal } as never, plan("withdraw"), w.store, foreign, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
    expect(w.manager["ops"].size).toBe(0);
    await w.manager.stop(); expect(w.manager["lastDrain"].attempted).toBe(0);
    await sleep(3_000);
  }, 30_000);
});

describe("C2-MIX success/pending exclusivity (non-abandoned)", () => {
  for (const dir of ["withdraw", "deposit"] as const) {
    it(`${dir}: confirmed movement + close() throws -> success terminal only, no receipt`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 100, closeThrows: true });
      const res: any = await run(w, c); await sleep(300);
      const term = w.emitted.filter(isTerminal);
      expect(res.success).toBe(true); expect(term).toHaveLength(1); expect(w.emitted.filter(isReceipt)).toHaveLength(0);
      expect(P(term[0]!).transferId).toBeTruthy(); expect(P(term[0]!).actionId).toBeTruthy(); expect(P(term[0]!).runId).toBe("run-c2");
    }, 30_000);
    it(`${dir}: late sync 3200ms -> exactly one receipt (count null), no terminal success, no duplicate later`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 3_200 });
      const res: any = await run(w, c); await sleep(1_500);
      expect(res.success).toBe(false);
      const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(1); expect(P(rec[0]!).count).toBeNull();
      expect(w.emitted.filter(isTerminal)).toHaveLength(0);
      expect(c.shared.moved).toBeGreaterThan(0);
    }, 30_000);
    it(`${dir}: reject after click -> one UNKNOWN receipt with null views`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 100, rejectAfterClick: true });
      const res: any = await run(w, c); await sleep(300);
      expect(res.success).toBe(false); const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(1);
      expect(P(rec[0]!)).toMatchObject({ measurementStatus: "UNKNOWN", count: null, citizenAfter: null, containerAfter: null, contents: null });
    }, 30_000);
    it(`${dir}: mismatched deltas (container view skewed) -> failure + one UNKNOWN receipt, never success`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 100, skewContainer: dir === "withdraw" ? 1 : -1 });
      const res: any = await run(w, c); await sleep(300);
      expect(res.success).toBe(false); const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(1);
      expect(P(rec[0]!).measurementStatus).toBe("UNKNOWN"); expect(P(rec[0]!).count).toBeNull();
      expect(w.emitted.filter(isTerminal)).toHaveLength(0);
    }, 30_000);
  }
  it("withdraw: a bus listener that throws on ItemWithdrawn -> observe success+pending double-record for one transferId", async () => {
    const w = world(); const c = addCitizen(w, "citizen_atlas", { lag: 100 });
    w.bus.on((e) => { if (e.type === "ItemWithdrawn") throw new Error("listener failure"); });
    let res: any; let thrown: unknown; try { res = await run(w, c); } catch (e) { thrown = e; } await sleep(300);
    const term = w.emitted.filter((e) => e.type === "ItemWithdrawn"); const rec = w.emitted.filter(isReceipt);
    console.log("C2-MIX listener-throw:", JSON.stringify({ success: res?.success, code: res?.code, thrown: String(thrown ?? ""), terminal: term.length, persistedTerminal: term[0] ? w.appended.includes(term[0].id) : null, receipts: rec.length, sameTransfer: term[0] && rec[0] ? P(term[0]).transferId === P(rec[0]).transferId : null, recStatus: rec[0] ? P(rec[0]).measurementStatus : null }));
    expect(term.length + rec.length).toBeGreaterThan(0);
  }, 30_000);
});
