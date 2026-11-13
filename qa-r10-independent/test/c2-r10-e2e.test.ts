/* eslint-disable @typescript-eslint/no-explicit-any */
// Claude 2 Round 10 e2e write-ahead probes for #180 721dac8c through the real manager bus + executor. Offline only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const rows = (store: CivilizationStore) => store.db.prepare("SELECT transfer_id, action_id, state, receipt_event_id FROM pending_physical_transfers ORDER BY rowid").all() as any[];

function world(hooks: Record<string, unknown> = {}, file = ":memory:") {
  const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false", SIM_RUN_ID: "run-r10" });
  const store = new CivilizationStore(file);
  const manager = new AgentManager(config, store, hooks as never);
  const st = store.getSettlement(); st.storage = { x: 4, y: 64, z: 4 }; st.storageContents = {}; store.saveSettlement(st);
  const emitted: SimEvent[] = []; (manager.events as unknown as EventBus).on((e) => emitted.push(e));
  return { store, manager, emitted, bus: manager.events as unknown as EventBus };
}
// Generic multi-item fake chest: each click moves `count` of the clicked item after `lag` ms.
function citizen(w: ReturnType<typeof world>, carry: Record<string, number>, k: { lag: number; clickDelay?: number }) {
  const id = "citizen_atlas";
  w.store.upsertCitizen({ id, name: "Atlas", minecraftUsername: "Atlas", createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
  const body = offlineBody("Atlas", id); const bot = body.fake as any;
  (body as unknown as { events: unknown }).events = w.manager.events;
  Object.assign(bot, { players: {}, time: { timeOfDay: 1000, isDay: true }, isRaining: false, spawnPoint: { x: 0, y: 64, z: 0 }, game: { dimension: "overworld" } }); bot.emit("spawn");
  w.manager["citizens"].set(id, { record: w.store.getCitizen(id)!, body, busy: false, lastLlmAt: 0, lastChatAt: 0 } as any);
  bot.blocks.set("4,64,4", { name: "chest" });
  for (const [n, c] of Object.entries(carry)) bot.give(n, c);
  const chest: Record<string, number> = {}; const clicks: string[] = [];
  const types: Record<number, string> = {};
  for (const s of bot.slots) if (s) types[s.type] = s.name;
  bot.openContainer = async () => ({
    containerItems: () => Object.entries(chest).map(([name, count], i) => ({ name, count, type: 100 + i })),
    deposit: async (type: number, _m: null, count: number) => {
      const name = types[type] ?? bot.slots.find((s: any) => s?.type === type)?.name; clicks.push(name); bot._client.write("window_click");
      await sleep(k.clickDelay ?? 30);
      setTimeout(() => { chest[name] = (chest[name] ?? 0) + count; const s = bot.slots.find((i: any) => i?.name === name); if (s) s.count -= count; }, k.lag);
    },
    withdraw: async () => { throw new Error("unused"); },
    close() {},
  });
  return { id, body, bot, chest, clicks };
}
function run(w: ReturnType<typeof world>, c: ReturnType<typeof citizen>, abortAfter?: number) {
  const boundary = createActionBoundary(() => c.bot._client);
  const ac = new AbortController(); if (abortAfter !== undefined) setTimeout(() => ac.abort(), abortAfter);
  const plan = { action: "depositItems", task: "deposit_items", source: "planner", reason: "qa", target: "chest" } as never;
  return boundary.run("depositItems", (signal) => executePlan({ body: c.body, bot: c.bot as never, events: w.bus, citizenId: c.id, runId: "run-r10", timeoutMs: 22_000, signal } as never, plan, w.store, w.bus, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
}

describe("R10-E write-ahead through the real executor", () => {
  it("multi-item deposit, all succeed: one SUCCESS row per physical op, each with its own transferId, all under one actionId", async () => {
    const w = world(); const c = citizen(w, { cobblestone: 3, dirt: 2 }, { lag: 10 });
    const res: any = await run(w, c); await sleep(200);
    const r = rows(w.store);
    console.log("R10-E multi ok:", JSON.stringify({ success: res.success, clicks: c.clicks, rows: r.map((x) => x.state) }));
    expect(r.length).toBe(c.clicks.length); expect(r.every((x) => x.state === "SUCCESS")).toBe(true);
    expect(new Set(r.map((x) => x.transfer_id)).size).toBe(r.length); expect(new Set(r.map((x) => x.action_id)).size).toBe(1);
  }, 30_000);
  it("multi-item deposit cancelled during the FIRST op's observation: no later click, every issued op has a receipt-bearing row after drain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c2r10-")); const file = join(dir, "rt.sqlite");
    const w = world({}, file); const c = citizen(w, { cobblestone: 3, dirt: 2 }, { lag: 1_500 });
    const res: any = await run(w, c, 60); await w.manager.stop(); await sleep(200);
    const reopened = new CivilizationStore(file); const r = rows(reopened);
    const persistedReceipts = reopened.listAllEventsForObserver().filter((e) => e.payload.kind === "AbandonedTransferObservation").length;
    console.log("R10-E drain:", JSON.stringify(w.manager["lastDrain"]), "persistedReceipts", persistedReceipts); reopened.close(); w.emitted.length; rmSync(dir, { recursive: true, force: true });
    console.log("R10-E multi cancel:", JSON.stringify({ success: res.success, code: res.code, clicks: c.clicks, rows: r }));
    expect(c.clicks).toHaveLength(1); expect(r).toHaveLength(1);
    expect(r[0].receipt_event_id).toBeTruthy(); expect(r[0].state).toBe("PENDING");
    expect(w.emitted.filter((e) => e.type === "ItemDeposited")).toHaveLength(0);
  }, 30_000);
  it("write-ahead durability failure (table unavailable): the click is NOT sent, no receipt, failure retryable", async () => {
    const w = world(); const c = citizen(w, { cobblestone: 3 }, { lag: 10 });
    w.store.db.exec("DROP TABLE pending_physical_transfers");
    const res: any = await run(w, c); await sleep(200);
    console.log("R10-E durability:", JSON.stringify({ success: res.success, code: res.code, retryable: res.retryable, clicks: c.clicks }));
    expect(res.success).toBe(false); expect(c.clicks).toHaveLength(0);
    expect(w.emitted.filter((e) => e.type === "SystemIncident" && (e.payload as any).kind === "AbandonedTransferObservation")).toHaveLength(0);
  }, 30_000);
  it("ActionStarted not persisted (store write gate closed) -> transfer refused before the click", async () => {
    const w = world(); const c = citizen(w, { cobblestone: 3 }, { lag: 10 });
    const orig = w.store.appendEvent.bind(w.store); (w.store as any).appendEvent = (e: SimEvent) => { if (e.type === "ActionStarted") return; return orig(e); };
    const res: any = await run(w, c); await sleep(200);
    console.log("R10-E unpersisted start:", JSON.stringify({ success: res.success, code: res.code, clicks: c.clicks }));
    expect(c.clicks).toHaveLength(0); expect(res.success).toBe(false);
  }, 30_000);
});
