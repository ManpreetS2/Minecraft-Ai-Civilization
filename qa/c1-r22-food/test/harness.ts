import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach } from "vitest";
import { EventBus, type BodyObservation, type SettlementState } from "@civ/shared";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { createActionBoundary } from "../../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import type { PlannedTask } from "../../../packages/agent-core/src/planner.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";

/**
 * Round 21 acceptance harness (QA only). Offline: fixture bots that share one world and ONE stateful stub furnace; every furnace mutation is a
 * `window_click` written through a client that has the REAL production packet guard installed by the REAL `createActionBoundary`.
 */
export const note = (tag: string) => (s: string) => { process.stderr.write(`${tag} ${s}\n`); };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = []; const stores: CivilizationStore[] = [];
afterAll(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

const audit = { actor: "orchestrator-config" as const, reason: "c1-r21 acceptance fixture" };
/** Four citizens, two communities (the independent 2v2 shape). `communities:false` gives the legacy single-settlement store. */
export function newStore(o: { communities?: boolean } = {}): CivilizationStore {
  const dir = mkdtempSync(join(tmpdir(), "r21-")); dirs.push(dir);
  const s = new CivilizationStore(join(dir, "civ.sqlite")); stores.push(s);
  for (const id of ["citizen_atlas", "citizen_maya", "citizen_theo", "citizen_ava"]) s.upsertCitizen({ id, name: id, minecraftUsername: id, createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
  if (o.communities !== false) {
    s.upsertCommunity("north", "North", audit); s.upsertCommunity("south", "South", audit);
    s.addCommunityMember("north", "citizen_atlas", audit); s.addCommunityMember("north", "citizen_maya", audit);
    s.addCommunityMember("south", "citizen_theo", audit); s.addCommunityMember("south", "citizen_ava", audit);
  }
  return s;
}
export const plan = (over: Partial<PlannedTask> = {}): PlannedTask => ({ goal: "survive", task: "smelt_item", action: "smeltItem", source: "planner", reason: "r21", priority: 0.9, item: "beef", ...over });
export const obs = (over: Partial<BodyObservation> = {}): BodyObservation => ({ username: "Atlas", connected: true, spawned: true, health: 20, food: 10, inventory: [], players: [], nearby: [], dimension: "overworld", ...over } as BodyObservation);
export const settlementWith = (furnaces: Array<{ x: number; y: number; z: number }> = []): SettlementState => ({ id: "s", name: "S", food: 0, wood: 0, stone: 0, beds: 0, housingCapacity: 0, tools: 0, shelterComplete: false, needs: ["NEED_FOOD"], ...(furnaces.length ? { workstations: { craftingTables: [], chests: [], furnaces } } : {}) } as SettlementState);

export type Slot = { name: string; count: number } | null;
export type FurnaceState = { input: Slot; fuel: Slot; output: Slot };
export const FURNACE_AT = { x: 3, y: 64, z: 3 };

export type World = ReturnType<typeof newWorld>;
/** One shared world + one furnace; add citizens with `world.citizen(id, inventory)`. */
export function newWorld(o: { furnace?: Partial<{ input: [string, number]; fuel: [string, number]; output: [string, number] }>; delayOutput?: boolean; furnaceBlock?: boolean; cookMs?: number; slowTakeInputMs?: number } = {}) {
  const shared = createSharedCraftWorld();
  if (o.furnaceBlock !== false) shared.blocks.set(`${FURNACE_AT.x},${FURNACE_AT.y},${FURNACE_AT.z}`, "furnace");
  const furnace: FurnaceState = { input: o.furnace?.input ? { name: o.furnace.input[0], count: o.furnace.input[1] } : null, fuel: o.furnace?.fuel ? { name: o.furnace.fuel[0], count: o.furnace.fuel[1] } : null, output: o.furnace?.output ? { name: o.furnace.output[0], count: o.furnace.output[1] } : null };
  const log: Array<{ who: string; call: string; active: boolean }> = [];
  const citizens = new Map<string, ReturnType<typeof makeCitizen>>();
  function makeCitizen(id: string, inventory: Array<{ name: string; count: number }>, ox = 0.5) {
    const fx = createMineflayerCraftFixture({ sharedWorld: shared, start: { x: ox, y: 64, z: 0.5 }, trees: [], inventory }); fx.ctx.citizenId = id;
    (fx.bot as unknown as { game: { dimension: string } }).game = { dimension: "minecraft:overworld" };
    const items = fx.bot.registry.itemsByName as Record<string, { id: number }>; const slots = (fx.bot.inventory as unknown as { slots: Array<unknown> }).slots;
    const nameOf = (t: number) => Object.keys(items).find((k) => items[k]!.id === t)!;
    const give = (name: string, count: number) => { const have = fx.items.find((x) => x.name === name); if (have) { have.count += count; return; } const slot = slots.findIndex((x, i) => i >= 9 && i <= 44 && !x); const st = { name, type: items[name]!.id, count, slot, metadata: null }; fx.items.push(st as never); slots[slot] = st; };
    const take = (t: number, c: number) => { const st = fx.items.find((x) => x.type === t); if (!st) return; st.count -= c; if (st.count <= 0) { fx.items.splice(fx.items.indexOf(st), 1); slots[st.slot] = null; } };
    // the client every furnace click goes through; the boundary installs the production packet guard on it
    const client = { write: (_name: string, _data?: Record<string, unknown>) => undefined };
    const boundary = createActionBoundary(() => client);
    let activeOwner = true; // set false by tests when they model deactivation; the guard itself is the real one
    const click = (call: string) => { let refused = false; try { client.write("window_click", {}); } catch (e) { refused = true; log.push({ who: id, call: `${call}:REFUSED`, active: false }); throw e; } finally { if (!refused) log.push({ who: id, call, active: activeOwner }); } };
    const wrap = (s: Slot) => (s ? { name: s.name, count: s.count, type: items[s.name]!.id } : null);
    (fx.bot as unknown as { openFurnace: () => Promise<unknown> }).openFurnace = async () => ({
      fuelItem: () => wrap(furnace.fuel), inputItem: () => wrap(furnace.input), outputItem: () => wrap(furnace.output),
      putInput: async (t: number, _m: unknown, c: number) => { click("putInput"); const n = nameOf(t); if (furnace.input && furnace.input.name !== n) throw new Error("slot occupied by another item"); take(t, c); furnace.input = { name: n, count: (furnace.input?.count ?? 0) + c }; if (o.cookMs !== undefined && n === "beef") { setTimeout(() => { if (furnace.input?.name === "beef" && furnace.fuel) { furnace.input.count -= 1; if (furnace.input.count === 0) furnace.input = null; furnace.output = { name: "cooked_beef", count: (furnace.output?.count ?? 0) + 1 }; } }, o.cookMs); } else if (!o.delayOutput && n === "beef") { furnace.input.count -= 1; if (furnace.input.count === 0) furnace.input = null; furnace.output = { name: "cooked_beef", count: (furnace.output?.count ?? 0) + 1 }; } },
      putFuel: async (t: number, _m: unknown, c: number) => { click("putFuel"); take(t, c); furnace.fuel = { name: nameOf(t), count: (furnace.fuel?.count ?? 0) + c }; },
      takeOutput: async () => { click("takeOutput"); if (furnace.output) give(furnace.output.name, furnace.output.count); furnace.output = null; },
      takeInput: async () => { if (o.slowTakeInputMs) await sleep(o.slowTakeInputMs); click("takeInput"); if (furnace.input) give(furnace.input.name, furnace.input.count); furnace.input = null; },
      takeFuel: async () => { click("takeFuel"); if (furnace.fuel) give(furnace.fuel.name, furnace.fuel.count); furnace.fuel = null; },
      close: () => undefined });
    return { id, fx, boundary, setOwnerActive: (v: boolean) => { activeOwner = v; }, count: (n: string) => fx.count(n) };
  }
  const world = {
    shared, furnace, log, citizens,
    citizen(id: string, inventory: Array<{ name: string; count: number }> = [], ox = 0.5) { const c = makeCitizen(id, inventory, ox); citizens.set(id, c); return c; },
    /** world-wide ledger of one item family across every inventory and the furnace (raw beef counts the cooked output it became) */
    ledger() {
      const sum = (f: (c: { count: (n: string) => number }) => number) => [...citizens.values()].reduce((s, c) => s + f(c), 0);
      const raw = sum((c) => c.count("beef") + c.count("cooked_beef")) + (furnace.input?.name === "beef" ? furnace.input.count : 0) + (furnace.output?.name === "cooked_beef" ? furnace.output.count : 0);
      const coal = sum((c) => c.count("coal")) + (furnace.fuel?.name === "coal" ? furnace.fuel.count : 0);
      return { raw, coal };
    },
  };
  return world;
}
/** Run `executePlan` for a citizen inside the REAL action boundary; abort/timeouts as the manager would apply them. */
export async function runInBoundary(c: ReturnType<World["citizen"]>, store: CivilizationStore, p: PlannedTask, o: { abortAfterMs?: number; timeoutMs?: number; graceMs?: number } = {}) {
  const ac = new AbortController();
  const run = c.boundary.run(p.action, (signal) => { c.fx.ctx.signal = signal; setNavigationBackend(c.fx.nav); return executePlan(c.fx.ctx, p, store, new EventBus()) as never; }, { signal: ac.signal, timeoutMs: o.timeoutMs ?? 20_000, graceMs: o.graceMs ?? 2_000 });
  if (o.abortAfterMs !== undefined) { await sleep(o.abortAfterMs); c.setOwnerActive(false); ac.abort(); }
  const r = (await run) as unknown as { success: boolean; code?: string; data?: Record<string, unknown> };
  await sleep(250); return r;
}
