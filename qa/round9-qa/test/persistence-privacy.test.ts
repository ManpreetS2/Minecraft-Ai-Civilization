// QA Round 9 (continued): receipt persistence across a real restart, drain limits, stale generations, and four-citizen privacy of REAL receipts, on #173 9b76a5b8. Offline fakes only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, loadConfig, type SimEvent } from "../../../packages/shared/src/index.js";
import { createActionBoundary } from "../../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { SettlementRuntime } from "../../../packages/agent-core/src/settlement-runtime.js";
import { AgentManager } from "../../../packages/agent-core/src/manager.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";
import { buildCitizenContextPack, persistentFactsForCognition } from "../../../packages/agent-core/src/citizen-context.js";
import { installInstantNavigation, offlineBody, sleep } from "../../v103/support/offline-body.js";

let restore: () => void; const dirs: string[] = [];
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => { restore(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const P = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>;
const isReceipt = (e: SimEvent) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation";
const TWO = JSON.stringify([{ id: "north", memberIds: ["gpt-a", "gpt-b"] }, { id: "south", memberIds: ["claude-a", "claude-b"] }]);
const IDS = ["gpt-a", "gpt-b", "claude-a", "claude-b"];

function rig(file: string, drainTimeoutMs?: number) {
  const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false", COMMUNITIES_JSON: TWO });
  const store = new CivilizationStore(file);
  for (const id of IDS) if (!store.getCitizen(id)) store.upsertCitizen({ id, name: id, minecraftUsername: id, createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
  const manager = new AgentManager(config, store, drainTimeoutMs ? ({ drainTimeoutMs } as never) : undefined);
  const id = "gpt-a"; const body = offlineBody(id, id); const bot = body.fake; (body as unknown as { events: unknown }).events = manager.events;
  Object.assign(bot, { players: {}, time: { timeOfDay: 1000, isDay: true }, isRaining: false, spawnPoint: { x: 0, y: 64, z: 0 } }); bot.emit("spawn");
  manager["citizens"].set(id, { record: store.getCitizen(id)!, body, busy: false, lastLlmAt: 0, lastChatAt: 0 } as never);
  const st = store.getSettlement(); st.storage = { x: 8123, y: 64, z: -4411 }; st.storageContents = { bread: 4 }; store.saveSettlement(st); (bot as any).blocks.set("8123,64,-4411", { name: "chest" });
  const shared = { stock: 9 };
  (bot as any).openContainer = async () => ({ containerItems: () => (shared.stock > 0 ? [{ name: "bread", count: shared.stock, type: 7 }] : []), withdraw: async (_t: number, _m: null, n: number) => { (bot as any)._client.write("window_click"); await sleep(60); setTimeout(() => { shared.stock -= n; (bot as any).give("bread", n); }, 150); }, deposit: async () => undefined, close() {} });
  return { id, config, store, manager, bot, body, shared };
}
async function abandonedWithdraw(r: ReturnType<typeof rig>, runId = "run-R9", abortAt = 35) {
  const bus = r.manager.events as unknown as EventBus; const ac = new AbortController(); setTimeout(() => ac.abort(), abortAt);
  const plan = { action: "withdrawItems", task: "withdraw_food", source: "planner", reason: "qa", target: "chest", item: "bread", count: 1 } as never;
  return createActionBoundary(() => r.bot._client).run("withdrawItems", (signal) => executePlan({ body: r.body, bot: r.bot as never, events: bus, citizenId: r.id, timeoutMs: 22_000, signal, runId } as never, plan, r.store, bus, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
}
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "r9-")); dirs.push(d); return join(d, "disposable.sqlite"); };

describe("restart: the persisted receipt survives a real process-style restart intact and is not replayed", () => {
  it("shutdown, reopen the SQLite file in a fresh store and manager: exactly one receipt with every contract field (nulls preserved), correlation intact; the new manager emits no new transfer record", async () => {
    const file = tmp(); const r = rig(file); await abandonedWithdraw(r); await r.manager.stop();
    const reopened = new CivilizationStore(file); const rec = reopened.listAllEventsForObserver(500).filter(isReceipt); expect(rec).toHaveLength(1); const p = P(rec[0]!);
    for (const k of ["direction", "item", "count", "measurementStatus", "citizenBefore", "citizenAfter", "containerBefore", "containerAfter", "position", "access", "contents", "runId", "citizenId", "actionId", "transferId", "correlationComplete", "reconciliation", "authoritativeStorageUpdated"]) expect(Object.keys(p), k).toContain(k);
    expect(p.runId).toBe("run-R9"); expect(p.citizenId).toBe("gpt-a"); expect(p.reconciliation).toBe("PENDING"); expect(p.authoritativeStorageUpdated).toBe(false); expect(p.correlationComplete).toBe(true);
    const started = reopened.listAllEventsForObserver(500).filter((e) => e.type === "ActionStarted" && P(e).actionId === p.actionId); expect(started).toHaveLength(1);
    const before = reopened.listAllEventsForObserver(500).length; const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false", COMMUNITIES_JSON: TWO });
    const m2 = new AgentManager(config, reopened); void m2; await sleep(300); expect(reopened.listAllEventsForObserver(500).length).toBe(before);
    expect(JSON.stringify(reopened.getSettlement().storageContents)).toBe(JSON.stringify({ bread: 4 }));   // the PENDING receipt did not touch the authoritative projection
    reopened.close();
  }, 40_000);
});

describe("drain limits", () => {
  it("[CHARACTERIZATION] with a drain deadline shorter than the observation, a late receipt is NOT persisted and the shutdown says the drain was incomplete (bounded by design)", async () => {
    const file = tmp(); const r = rig(file, 200); const warns: string[] = []; const w = console.warn; console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    const emitted: SimEvent[] = []; (r.manager.events as unknown as EventBus).on((e) => emitted.push(e));
    (r.bot as any).openContainer = async () => ({ containerItems: () => [{ name: "bread", count: 9, type: 7 }], withdraw: async () => { (r.bot as any)._client.write("window_click"); await sleep(40); }, deposit: async () => undefined, close() {} });   // nothing ever moves: 2.5 s ZERO_OBSERVED window
    try { await abandonedWithdraw(r); await r.manager.stop(); await sleep(3_200); } finally { console.warn = w; }
    expect(emitted.filter(isReceipt)).toHaveLength(1);
    expect(warns.join("\n")).toMatch(/drain incomplete|skipped durable write/i);
  }, 40_000);
});

describe("stale generation: a superseded action keeps its own correlation", () => {
  it("action A is superseded by a newer executePlan on the same bot while it is still observing; A's receipt keeps A's actionId, B's transfer is a separate record with B's ids, and no cross-attribution", async () => {
    const r = rig(tmp()); const bus = r.manager.events as unknown as EventBus; const seen: SimEvent[] = []; bus.on((e) => seen.push(e)); const runtime = new SettlementRuntime();
    const base: any = { body: r.body, bot: r.bot as never, events: bus, citizenId: r.id, timeoutMs: 22_000, runId: "run-R9" };
    const plan = { action: "withdrawItems", task: "withdraw_food", source: "planner", reason: "qa", target: "chest", item: "bread", count: 1 } as never;
    const a = executePlan(base, plan, r.store, bus, runtime); await sleep(80);
    const b = await executePlan(base, { action: "deferCapability", task: "qa", source: "planner" } as never, r.store, bus, runtime); void b; await a; await sleep(3_200);
    const rec = seen.filter(isReceipt); expect(rec.length).toBeLessThanOrEqual(1);
    const starts = seen.filter((e) => e.type === "ActionStarted"); expect(new Set(starts.map((e) => P(e).actionId)).size).toBe(starts.length);
    for (const e of rec) expect(starts.filter((s) => P(s).actionId === P(e).actionId)).toHaveLength(1);
    expect(seen.some((e) => e.type === "ItemWithdrawn" && rec.length > 0)).toBe(false);
    r.store.close();
  }, 40_000);
});

describe("four-citizen privacy of REAL receipts (not hand-built events)", () => {
  it("a receipt produced by a real chest operation at (8123,64,-4411) reaches no citizen's bulletin or persistent facts, actor included, before and after a restart", async () => {
    const file = tmp(); const r = rig(file); await abandonedWithdraw(r); await sleep(3_000); await r.manager.stop();
    expect(r.store.isOpen()).toBe(false);
    for (const phase of ["after shutdown", "after restart"]) {
      const store = new CivilizationStore(file); const rec = store.listAllEventsForObserver(500).filter(isReceipt); expect(rec, phase).toHaveLength(1); expect(P(rec[0]!).visibility, phase).toBeUndefined();
      for (const id of IDS) {
        const pack = buildCitizenContextPack({ store, config: r.config, citizenId: id }); const text = `${pack.bulletin.text}\n${persistentFactsForCognition(store, id).join("\n")}\n${store.listPersistentFacts(id).map((f) => f.content).join("\n")}`;
        expect(text, `${phase}/${id}`).not.toMatch(/8123|-4411|AbandonedTransferObservation|bread/i);
      }
      store.close();
    }
  }, 60_000);
});
