/* eslint-disable @typescript-eslint/no-explicit-any */
// Claude 2 Round 10 overlay for #173 44506b34: malformed chest observations (no coercion), explicit direction, retryable after issued click/subscriber failure, window cleanup. Offline only.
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

type Knobs = { dir?: "withdraw" | "deposit"; lag: number; rejectAfterClick?: boolean; closeThrows?: boolean; skewContainer?: number; bad?: { when: "before" | "after"; extra: any[] }; throwBeforeClick?: boolean };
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
  let clicked = false; (bot as any).__closed = 0; (bot as any).__clicks = 0;
  const click = async (_t: number, _m: null, count: number) => {
    if (k.throwBeforeClick) throw new Error("slot lookup failed before click");
    bot._client.write("window_click"); clicked = true; (bot as any).__clicks++; await sleep(60);
    if (k.rejectAfterClick) { setTimeout(() => apply(count), k.lag); throw new Error("window closed (disconnect)"); }
    setTimeout(() => apply(count), k.lag);
  };
  bot.openContainer = async () => ({
    containerItems: () => { const n = shared.stock + (shared.moved ? (k.skewContainer ?? 0) : 0); const base = n > 0 || dir === "deposit" ? [{ name: "bread", count: n, type: 7 }] : [];
      if (k.bad && (k.bad.when === "before" ? !clicked : clicked)) return [...base, ...k.bad.extra]; return base; },
    withdraw: click, deposit: click,
    close() { (bot as any).__closed++; if (k.closeThrows && clicked) throw new Error("close failed"); },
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

const MALFORMED: Array<[string, any[]]> = [
  ["numeric string count", [{ name: "bread", count: "3", type: 7 }]],
  ["NaN count", [{ name: "bread", count: Number.NaN, type: 7 }]],
  ["fractional count", [{ name: "bread", count: 1.5, type: 7 }]],
  ["negative count", [{ name: "bread", count: -2, type: 7 }]],
  ["null entry", [null]],
  ["namespaced/uppercase name", [{ name: "Minecraft:Bread", count: 1, type: 7 }]],
  ["unsafe sum overflow", [{ name: "bread", count: Number.MAX_SAFE_INTEGER, type: 7 }]],
  ["other item malformed", [{ name: "stone", count: "9", type: 1 }]],
];

describe("R10-MAL malformed chest observation BEFORE the click: no click, no receipt, no events, window closed", () => {
  for (const dir of ["withdraw", "deposit"] as const) for (const [label, extra] of MALFORMED) {
    it(`${dir}: ${label}`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 50, bad: { when: "before", extra } });
      const res: any = await run(w, c); await sleep(200);
      expect(res.success).toBe(false);
      expect((c.bot as any).__clicks).toBe(0); expect(c.shared.moved).toBe(0);
      expect(w.emitted.filter(isReceipt)).toHaveLength(0); expect(w.emitted.filter(isTerminal)).toHaveLength(0);
      expect(res.retryable).not.toBe(false); // nothing was issued
      expect((c.bot as any).__closed).toBeGreaterThan(0); // the opened window must not leak
    }, 30_000);
  }
});

describe("R10-MAL malformed chest observation AFTER the click: never success, exactly one UNKNOWN receipt, no coerced count", () => {
  for (const dir of ["withdraw", "deposit"] as const) for (const [label, extra] of MALFORMED) {
    it(`${dir}: ${label}`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 20, bad: { when: "after", extra } });
      const res: any = await run(w, c); await sleep(300);
      expect(res.success).toBe(false); expect(c.shared.moved).toBeGreaterThan(0);
      expect(w.emitted.filter(isTerminal)).toHaveLength(0);
      const rec = w.emitted.filter(isReceipt); expect(rec).toHaveLength(1);
      expect(P(rec[0]!)).toMatchObject({ direction: dir, containerAfter: null, count: null, measurementStatus: "UNKNOWN" });
      expect(w.appended).toContain(rec[0]!.id);
      console.log("R10-MAL after", dir, label, JSON.stringify({ code: res.code, retryable: res.retryable }));
    }, 30_000);
  }
});

describe("R10-RET retryable semantics after an issued click", () => {
  for (const dir of ["withdraw", "deposit"] as const) {
    it(`${dir}: throw BEFORE the click -> retryable, no receipt`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 20, throwBeforeClick: true });
      const res: any = await run(w, c); await sleep(200);
      expect(res.success).toBe(false); expect(res.retryable).toBe(true); expect(w.emitted.filter(isReceipt)).toHaveLength(0);
    }, 30_000);
    it(`${dir}: reject AFTER the click -> one UNKNOWN receipt and NOT retryable`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 20, rejectAfterClick: true });
      const res: any = await run(w, c); await sleep(300);
      expect(res.success).toBe(false); expect(w.emitted.filter(isReceipt)).toHaveLength(1); expect(res.retryable).toBe(false);
    }, 30_000);
    it(`${dir}: subscriber throws on the success event -> one terminal (direction=${dir}), no receipt, NOT retryable, persisted`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 20 });
      const t = dir === "withdraw" ? "ItemWithdrawn" : "ItemDeposited";
      w.bus.on((e) => { if (e.type === t) throw new Error("subscriber failure"); });
      const res: any = await run(w, c); await sleep(300);
      const term = w.emitted.filter(isTerminal); expect(term).toHaveLength(1); expect(P(term[0]!).direction).toBe(dir);
      expect(w.appended).toContain(term[0]!.id); expect(w.emitted.filter(isReceipt)).toHaveLength(0);
      expect(res.success).toBe(false); expect(res.retryable).toBe(false); expect((c.bot as any).__clicks).toBe(1);
    }, 30_000);
    it(`${dir}: unresolved non-abandoned path (late sync) -> receipt emitted; record retryable flag [consistency probe]`, async () => {
      const w = world(); const c = addCitizen(w, "citizen_atlas", { dir, lag: 3_200 });
      const res: any = await run(w, c); await sleep(1_500);
      expect(w.emitted.filter(isReceipt)).toHaveLength(1);
      console.log("R10-RET late-sync", dir, JSON.stringify({ code: res.code, retryable: res.retryable }));
    }, 30_000);
  }
});
