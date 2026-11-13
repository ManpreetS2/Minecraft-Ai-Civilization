/* eslint-disable @typescript-eslint/no-explicit-any -- independent fake-adapter probes; assertions preserved */
// QA Round 7 / Mission 1: receipt persistence, correlation identifiers and interleaved citizens for the chest lineage (#173 contract). Offline only.
// Runtime IDs (runId/actionId/transferId) are harness-generated correlation values, NOT Paper transaction signatures; these tests check they join and cannot be spoofed by a model plan, nothing more.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type SimEvent } from "../../../packages/shared/src/index.js";
import { createActionBoundary } from "../../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { SettlementRuntime } from "../../../packages/agent-core/src/settlement-runtime.js";
import { installInstantNavigation, sleep } from "../../v103/support/offline-body.js";
import { loadConfig } from "../../../packages/shared/src/index.js";
import { AgentManager } from "../../../packages/agent-core/src/manager.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";
import { offlineBody } from "../../v103/support/offline-body.js";

/** Same wiring as qa/v103/support/manager-rig.ts, but with a per-citizen Minecraft username so two citizens can coexist (the stock rig hard-codes "Atlas"). */
function rig(opts: { id?: string } = {}) {
  const id = opts.id ?? "citizen_atlas"; const username = id === "citizen_atlas" ? "Atlas" : id;
  const config = loadConfig({ DEMO_PROFILE: "none", LLM_PROVIDER: "none", LLM_ENABLED: "false", CLOUD_LLM_ENABLED: "false" });
  const store = new CivilizationStore(":memory:");
  store.upsertCitizen({ id, name: username, minecraftUsername: username, createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
  const manager = new AgentManager(config, store); const body = offlineBody(username, id); const bot = body.fake;
  (body as unknown as { events: unknown }).events = manager.events;
  Object.assign(bot, { players: {}, time: { timeOfDay: 1000, isDay: true }, isRaining: false, spawnPoint: { x: 0, y: 64, z: 0 } }); bot.emit("spawn");
  const citizen: any = { record: store.getCitizen(id)!, body, busy: false, lastLlmAt: 0, lastChatAt: 0 }; manager["citizens"].set(id, citizen);
  return { id, config, store, manager, body, bot, citizen };
}

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());
const P = (e: SimEvent) => e.payload as Record<string, unknown>;
const isReceipt = (e: SimEvent) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation";

/** One settlement-chest citizen whose chest is a shared state object; confirmation then a lagged server-side effect. */
function citizen(id: string, shared: { stock: number; moved: number }, lag: number, hold?: Set<string>) {
  const r = rig({ id }); const bot = r.bot as any;
  const st = r.store.getSettlement(); st.storage = { x: 4, y: 64, z: 4 }; st.storageContents = { bread: 4 }; r.store.saveSettlement(st);
  bot.blocks.set("4,64,4", { name: "chest" });
  bot.openContainer = async () => ({
    containerItems: () => (shared.stock > 0 ? [{ name: "bread", count: shared.stock, type: 7 }] : []),
    withdraw: async (_t: number, _m: null, count: number) => { bot._client.write("window_click"); await sleep(60); setTimeout(() => { shared.stock -= count; shared.moved += count; bot.give("bread", count); hold?.add(id); }, lag); },
    deposit: async () => undefined, close() {},
  });
  return r;
}
async function runAbandoned(r: ReturnType<typeof rig>, extraCtx: Record<string, unknown> = {}, planExtra: Record<string, unknown> = {}) {
  const bus = r.manager.events as unknown as EventBus; const boundary = createActionBoundary(() => r.bot._client);
  const ac = new AbortController(); setTimeout(() => ac.abort(), 35);
  const plan = { action: "withdrawItems", task: "withdraw_food", source: "planner", reason: "qa", target: "chest", item: "bread", count: 1, ...planExtra } as never;
  const res = await boundary.run("withdrawItems", (signal) => executePlan({ body: r.body, bot: r.bot as never, events: bus, citizenId: r.id, timeoutMs: 22_000, signal, ...extraCtx } as never, plan, r.store, bus, new SettlementRuntime()), { timeoutMs: 20_000, signal: ac.signal });
  return res;
}

describe("persisted receipt and correlation identifiers (real manager event bus, real SQLite store)", () => {
  it("the pending receipt is persisted with every contract field, JSON nulls preserved, and joins to its ActionStarted record by actionId and runId", async () => {
    const r = citizen("citizen_atlas", { stock: 4, moved: 0 }, 150);
    await runAbandoned(r, { runId: "run-QA-1" }); await sleep(700);
    const all = r.store.listAllEventsForObserver(500); const rec = all.filter(isReceipt); expect(rec).toHaveLength(1);
    const p = P(rec[0]!); for (const k of ["direction", "item", "count", "measurementStatus", "citizenBefore", "citizenAfter", "containerBefore", "containerAfter", "position", "access", "contents", "runId", "citizenId", "actionId", "transferId", "correlationComplete", "kind", "reconciliation", "authoritativeStorageUpdated"]) expect(Object.keys(p), k).toContain(k);
    expect(p.runId).toBe("run-QA-1"); expect(p.citizenId).toBe("citizen_atlas"); expect(p.correlationComplete).toBe(true); expect(p.authoritativeStorageUpdated).toBe(false); expect(p.reconciliation).toBe("PENDING");
    const started = all.filter((e) => e.type === "ActionStarted" && P(e).actionId === p.actionId); expect(started).toHaveLength(1); expect(P(started[0]!).runId).toBe("run-QA-1");
    // Observation, not an assertion: an abandoned action emits no ActionFailed/ActionCompleted from the executor (the boundary records the TIMEOUT/CANCELLED outcome), so the join is receipt <-> ActionStarted.
    const finished = all.filter((e) => (e.type === "ActionFailed" || e.type === "ActionCompleted") && P(e).actionId === p.actionId); expect(finished.filter((e) => e.type === "ActionCompleted")).toEqual([]);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length); // SimEvent.id stays the unique message id
    expect(rec[0]!.citizenId).toBe("citizen_atlas");
  }, 30_000);
  it("a model plan cannot supply or override runId / actionId / transferId / citizenId / count / measurementStatus on the receipt", async () => {
    const r = citizen("citizen_atlas", { stock: 4, moved: 0 }, 150);
    await runAbandoned(r, { runId: "run-QA-2" }, { runId: "plan-run", actionId: "plan-action", transferId: "plan-transfer", citizenId: "someone-else", measurementStatus: "CONFIRMED_ZERO", count: 99, reconciliation: "RESOLVED", authoritativeStorageUpdated: true });
    await sleep(700); const rec = r.store.listAllEventsForObserver(500).filter(isReceipt); expect(rec).toHaveLength(1); const p = P(rec[0]!);
    expect(p.runId).toBe("run-QA-2"); expect(p.actionId).not.toBe("plan-action"); expect(p.transferId).not.toBe("plan-transfer"); expect(p.citizenId).toBe("citizen_atlas");
    expect(p.measurementStatus).not.toBe("CONFIRMED_ZERO"); expect(p.count).not.toBe(99); expect(p.reconciliation).toBe("PENDING"); expect(p.authoritativeStorageUpdated).toBe(false);
  }, 30_000);
  it("without a runId in the context the receipt keeps runId null and correlationComplete false (no invented run id), and the physical receipt still exists", async () => {
    const r = citizen("citizen_atlas", { stock: 4, moved: 0 }, 150);
    await runAbandoned(r); await sleep(700); const p = P(r.store.listAllEventsForObserver(500).filter(isReceipt)[0]!);
    expect(p.runId).toBeNull(); expect(p.correlationComplete).toBe(false); expect(p.actionId).toBeTruthy(); expect(p.transferId).toBeTruthy();
  }, 30_000);
  it("two sequential abandoned actions of one citizen get distinct actionIds and transferIds, and each receipt joins only its own action", async () => {
    const shared = { stock: 4, moved: 0 }; const r = citizen("citizen_atlas", shared, 150);
    await runAbandoned(r, { runId: "run-QA-3" }); await sleep(600); await runAbandoned(r, { runId: "run-QA-3" }); await sleep(700);
    const all = r.store.listAllEventsForObserver(500); const rec = all.filter(isReceipt); expect(rec).toHaveLength(2);
    expect(new Set(rec.map((e) => P(e).actionId)).size).toBe(2); expect(new Set(rec.map((e) => P(e).transferId)).size).toBe(2);
    for (const e of rec) expect(all.filter((s) => s.type === "ActionStarted" && P(s).actionId === P(e).actionId)).toHaveLength(1);
    expect(shared.moved).toBe(2);
  }, 30_000);
  it("the receipt is neither a Paper transaction identity nor authenticated: it claims no signature, server id or attestation field", async () => {
    const r = citizen("citizen_atlas", { stock: 4, moved: 0 }, 150); await runAbandoned(r, { runId: "run-QA-4" }); await sleep(700);
    const p = P(r.store.listAllEventsForObserver(500).filter(isReceipt)[0]!); expect(Object.keys(p).filter((k) => /sign|attest|server|paper|tx|transaction/i.test(k))).toEqual([]);
  }, 30_000);
});

describe("multiple interleaved citizens on one chest", () => {
  it("two citizens withdraw concurrently, both abandoned: each receipt names its own citizen, no receipt over-claims, confirmed counts never exceed the physical movement, no terminal success", async () => {
    const shared = { stock: 4, moved: 0 }; const a = citizen("citizen_a", shared, 120); const b = citizen("citizen_b", shared, 120);
    await Promise.all([runAbandoned(a, { runId: "run-QA-5" }), runAbandoned(b, { runId: "run-QA-5" })]); await sleep(900);
    const ra = a.store.listAllEventsForObserver(500), rb = b.store.listAllEventsForObserver(500);
    const reca = ra.filter(isReceipt), recb = rb.filter(isReceipt); expect(reca).toHaveLength(1); expect(recb).toHaveLength(1);
    expect(P(reca[0]!).citizenId).toBe("citizen_a"); expect(P(recb[0]!).citizenId).toBe("citizen_b");
    const confirmed = [...reca, ...recb].filter((e) => P(e).measurementStatus === "CONFIRMED_MOVEMENT").reduce((n, e) => n + (P(e).count as number), 0);
    expect(confirmed).toBeLessThanOrEqual(shared.moved); expect(shared.moved).toBe(2);
    for (const e of [...reca, ...recb]) { expect(["CONFIRMED_MOVEMENT", "ZERO_OBSERVED", "UNKNOWN"]).toContain(P(e).measurementStatus); if (P(e).measurementStatus !== "CONFIRMED_MOVEMENT") expect(P(e).count).toBeNull(); }
    expect([...ra, ...rb].some((e) => e.type === "ItemWithdrawn" || e.type === "ActionCompleted")).toBe(false);
    expect(a.bot.count("bread") + b.bot.count("bread") + shared.stock).toBe(4);
  }, 30_000);
  it("a citizen whose own click moved nothing is never credited with another citizen's movement (no CONFIRMED_MOVEMENT with a count it did not receive)", async () => {
    const shared = { stock: 4, moved: 0 }; const a = citizen("citizen_a", shared, 120); const b = citizen("citizen_b", shared, 120);
    (b.bot as any).openContainer = async () => ({ containerItems: () => (shared.stock > 0 ? [{ name: "bread", count: shared.stock, type: 7 }] : []), withdraw: async () => { (b.bot as any)._client.write("window_click"); await sleep(60); }, deposit: async () => undefined, close() {} });
    await Promise.all([runAbandoned(a, { runId: "run-QA-6" }), runAbandoned(b, { runId: "run-QA-6" })]); await sleep(3_400);
    const recb = b.store.listAllEventsForObserver(500).filter(isReceipt); expect(recb).toHaveLength(1);
    expect(P(recb[0]!).measurementStatus).not.toBe("CONFIRMED_MOVEMENT"); expect(P(recb[0]!).count).toBeNull(); expect(b.bot.count("bread")).toBe(0);
  }, 30_000);
});

describe("shutdown while an abandoned transfer is still inside its bounded observation", () => {
  it("a receipt emitted after the manager stopped and closed its store is not silently lost: it must be persisted, or shutdown must wait for it", async () => {
    const shared = { stock: 4, moved: 0 }; const r = citizen("citizen_atlas", shared, 1_500);
    const emitted: SimEvent[] = []; (r.manager.events as unknown as EventBus).on((e) => emitted.push(e));
    const appended: string[] = []; const orig = r.store.appendEvent.bind(r.store); (r.store as any).appendEvent = (e: SimEvent) => { appended.push(e.id); return orig(e); };
    await runAbandoned(r, { runId: "run-QA-7" });          // boundary has already returned TIMEOUT/CANCELLED; the skill is still observing
    await r.manager.stop(); await sleep(3_500);              // shutdown, then let the skill finish its 2.5 s wait
    const rec = emitted.filter(isReceipt);
    expect(rec.length, "the skill must still emit its receipt").toBe(1);
    expect(appended, "the emitted receipt must have been written to the store (or drain must have waited for it)").toContain(rec[0]!.id);
  }, 30_000);
});
