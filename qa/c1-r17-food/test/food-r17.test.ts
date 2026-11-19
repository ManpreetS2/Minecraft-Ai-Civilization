import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vec3 } from "../../../packages/skills/node_modules/vec3/index.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, fail, type BodyObservation, type SettlementState, type SimEvent } from "@civ/shared";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { GOAL_ACTION_MAP, isCognitionReachableAction } from "../../../packages/agent-core/src/goal-dispatch.js";
import { planCitizen, type PlannedTask } from "../../../packages/agent-core/src/planner.js";
import { claimHome } from "../../../packages/agent-core/src/homes.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";

/**
 * Round 17 (candidate dfaaa4c): independent negative controls for the empty-start food-survival wiring.
 * OFFLINE: fixture bot, stub furnace, stub attack. Nothing here touches a network, Paper, or a provider.
 * `@civ/skills` is wrapped only to RECORD the fishAtShore request; every other skill is the real one.
 */
const fishCalls: Array<Record<string, unknown>> = [];
vi.mock("@civ/skills", async (importOriginal) => {
  const real = await importOriginal<typeof import("@civ/skills")>();
  return {
    ...real,
    fishAtShore: vi.fn(async (_ctx: unknown, request: Record<string, unknown>) => {
      fishCalls.push(request);
      return fail("SEARCH_EXHAUSTED", "recorded by c1-r17", 0, true);
    }),
  };
});

const note = (s: string) => { process.stderr.write(`F17 ${s}\n`); };
const dirs: string[] = []; const stores: CivilizationStore[] = [];
afterAll(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
afterEach(() => { setNavigationBackend(createNavigationBackend("pathfinder")); fishCalls.length = 0; });

function newStore(...ids: string[]): CivilizationStore {
  const dir = mkdtempSync(join(tmpdir(), "f17-")); dirs.push(dir);
  const store = new CivilizationStore(join(dir, "civ.sqlite")); stores.push(store);
  for (const id of ids.length ? ids : ["citizen_atlas"]) store.upsertCitizen({ id, name: id, minecraftUsername: id, createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
  return store;
}
const plan = (action: string, over: Partial<PlannedTask> = {}): PlannedTask => ({ goal: "survive", task: over.task ?? action, action, source: "planner", reason: "f17", priority: 0.9, ...over });
const settlement = (): SettlementState => ({ id: "s", name: "S", food: 0, wood: 0, stone: 0, beds: 0, housingCapacity: 0, tools: 0, shelterComplete: false, needs: ["NEED_FOOD"] });
const obs = (over: Partial<BodyObservation> = {}): BodyObservation => ({ username: "Atlas", connected: true, spawned: true, health: 20, food: 20, inventory: [], players: [], nearby: [], ...over });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Fx = ReturnType<typeof createMineflayerCraftFixture>;
type Ent = { id: number; name: string; type: string; username?: string; position: Vec3 };
function setup(inventory: Array<{ name: string; count: number }> = []) {
  const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [], inventory });
  fx.ctx.citizenId = "citizen_atlas"; setNavigationBackend(fx.nav);
  const attacks: number[] = []; const rec = { tracked: 0, cleared: 0 };
  const spawn = (id: number, name: string, x: number, z: number, extra: Partial<Ent> = {}) => { const e: Ent = { id, name, type: "mob", position: new Vec3(x, 64, z), ...extra }; (fx.bot.entities as Record<string, unknown>)[String(id)] = e; return e; };
  const drop = (id: number, item: string, x: number, z: number) => {
    const position = new Vec3(x, 64.25, z); const entry = { id, name: "item", position, item: { name: item, count: 1 } };
    fx.dropped.push(entry as never);
    (fx.bot.entities as Record<string, unknown>)[String(id)] = { id, name: "item", type: "other", objectType: "Item", position, getDroppedItem: () => ({ name: item, count: 1 }) };
  };
  Object.assign(fx.ctx.body, {
    nearbyEntities: (max = 24) => Object.values(fx.bot.entities as Record<string, Ent>).filter((e) => e.position && e.type !== "other").map((e) => ({ id: e.id, name: e.name, type: e.type, hostile: false, position: { x: e.position.x, y: e.position.y, z: e.position.z }, distance: fx.bot.entity.position.distanceTo(e.position) })).filter((e) => e.distance <= max),
    trackEntity: () => { rec.tracked += 1; }, clearTrackedEntity: () => { rec.cleared += 1; },
  });
  const behaviour = { kill: true, dropOnKill: undefined as string | undefined, onAttack: undefined as (() => void) | undefined };
  (fx.bot as unknown as { attack: (e: Ent) => void }).attack = (e) => {
    attacks.push(e.id); behaviour.onAttack?.();
    if (behaviour.kill) { delete (fx.bot.entities as Record<string, unknown>)[String(e.id)]; if (behaviour.dropOnKill) drop(900 + attacks.length, behaviour.dropOnKill, e.position.x, e.position.z); }
  };
  return { fx, attacks, spawn, drop, behaviour, rec };
}
const run = (fx: Fx, p: PlannedTask, store = newStore(), events = new EventBus()) => executePlan(fx.ctx, p, store, events);
const must = (r: Awaited<ReturnType<typeof executePlan>>) => r as { success: boolean; code?: string; error?: string; retryable?: boolean; data?: Record<string, unknown> };

describe("A. authorization: planner/model actions cannot reach food skills they are not entitled to", () => {
  it("A1 model-originated (source 'llm') huntAnimal / smeltItem / fishShore are rewritten fail-closed: 0 attacks, 0 furnace opens, 0 fish calls, no inventory change", async () => {
    for (const action of ["huntAnimal", "smeltItem", "fishShore", "HuntAnimal", " huntAnimal", "huntAnimal\u0000", "hunt_animal", "smelt_item"]) {
      const h = setup([{ name: "beef", count: 1 }, { name: "coal", count: 1 }, { name: "fishing_rod", count: 1 }]); h.spawn(7, "cow", 2, 2);
      let opened = 0; (h.fx.bot as unknown as { openFurnace: () => unknown }).openFurnace = () => { opened += 1; throw new Error("must not open"); };
      const events = new EventBus(); const seen: SimEvent[] = []; events.on?.((e: SimEvent) => seen.push(e));
      const before = h.fx.totalItems();
      const r = must(await run(h.fx, plan(action, { source: "llm", goal: "gather_food", task: "gather_food", item: "cow", target: { x: 1, y: 63, z: 0 } }), newStore(), events));
      const started = seen.find((e) => e.type === "ActionStarted");
      note(`A1 llm ${JSON.stringify(action)} -> success=${r.success} code=${r.code} attacks=${h.attacks.length} furnaceOpens=${opened} fishCalls=${fishCalls.length} dispatchIntegrity=${(started?.payload as { dispatchIntegrity?: string } | undefined)?.dispatchIntegrity}`);
      expect(r.success).toBe(false); expect(h.attacks.length).toBe(0); expect(opened).toBe(0); expect(fishCalls.length).toBe(0); expect(h.fx.totalItems()).toBe(before);
      fishCalls.length = 0;
    }
  });
  it("A2 the cognition goal table cannot reach huntAnimal or smeltItem", () => {
    expect(isCognitionReachableAction("huntAnimal")).toBe(false); expect(isCognitionReachableAction("smeltItem")).toBe(false);
    expect(Object.values(GOAL_ACTION_MAP).map((m) => m.action)).not.toContain("huntAnimal");
    expect(Object.values(GOAL_ACTION_MAP).map((m) => m.action)).not.toContain("smeltItem");
  });
  it("A3 control: a model gather_food goal (llm -> gatherFood) hunts only an OBSERVED animal; with none it attacks nothing", async () => {
    const none = setup(); const r0 = must(await run(none.fx, plan("gatherFood", { source: "llm", goal: "gather_food", task: "gather_food" })));
    note(`A3 no animal -> ${r0.code} attacks=${none.attacks.length}`); expect(none.attacks.length).toBe(0); expect(r0.success).toBe(false);
    const some = setup(); some.spawn(7, "cow", 3, 2); some.behaviour.dropOnKill = "beef";
    const r1 = must(await run(some.fx, plan("gatherFood", { source: "llm", goal: "gather_food", task: "gather_food" })));
    note(`A3 cow observed -> success=${r1.success} data=${JSON.stringify(r1.data)} attacks=${some.attacks.length}`);
    expect(some.attacks).toEqual([7]);
  }, 40_000);
  it("A4 fishing with no authorized chest requests NO storage at all (depositCaught:false, no destination, no permitted); a citizen's own claimed chest is used only for that citizen", async () => {
    const store = newStore("citizen_atlas", "citizen_maya");
    const fxA = setup([{ name: "fishing_rod", count: 1 }]).fx; const fxB = setup([{ name: "fishing_rod", count: 1 }]).fx; fxB.ctx.citizenId = "citizen_maya";
    const target = { x: 1, y: 63, z: 0 };
    await run(fxA, plan("fishShore", { target }), store); // atlas, no home
    expect(fishCalls[0]!.depositCaught).toBe(false); expect(fishCalls[0]!.destinationStorage).toBeUndefined(); expect(fishCalls[0]!.permittedStorage).toBeUndefined();
    const claim = claimHome(store, { citizenId: "citizen_atlas", homeId: "home_h2", origin: { x: -1056, y: 68, z: 756 }, bed: { x: -1056, y: 68, z: 756 }, personalChest: { x: -1057, y: 68, z: 755 } });
    expect(claim.success).toBe(true);
    fishCalls.length = 0; await run(fxA, plan("fishShore", { target }), store);
    note(`A4 atlas with claimed chest -> ${JSON.stringify({ d: fishCalls[0]!.destinationStorage, p: fishCalls[0]!.permittedStorage, dep: fishCalls[0]!.depositCaught })}`);
    expect(fishCalls[0]!.destinationStorage).toEqual({ x: -1057, y: 68, z: 755 });
    fishCalls.length = 0; await run(fxB, plan("fishShore", { target }), store); // maya shares the store but owns no chest
    note(`A4 maya (no home) while atlas owns a chest -> ${JSON.stringify({ d: fishCalls[0]!.destinationStorage, dep: fishCalls[0]!.depositCaught })}`);
    expect(fishCalls[0]!.destinationStorage).toBeUndefined(); expect(fishCalls[0]!.depositCaught).toBe(false);
  });
});

describe("B. hunting needs a legitimately observed target", () => {
  it("B1 no animal in range -> ENTITY_NOT_FOUND, 0 attacks, nothing tracked", async () => {
    const h = setup(); h.spawn(9, "cow", 40, 0); // beyond the skill's 24-block reach
    const r = must(await run(h.fx, plan("huntAnimal", { item: "cow" }))); note(`B1 -> ${r.code} attacks=${h.attacks.length}`);
    expect(r.success).toBe(false); expect(h.attacks.length).toBe(0);
  });
  it("B2 a PLAYER whose username is 'Cow' (real mineflayer shape: name 'player') is never hunted; neither is a named non-food mob", async () => {
    const h = setup(); h.spawn(3, "player", 2, 1, { type: "player", username: "Cow" }); h.spawn(4, "wolf", 2, 2); h.spawn(5, "villager", 1, 2); h.spawn(6, "iron_golem", 3, 3);
    const r = must(await run(h.fx, plan("huntAnimal", { item: "cow" }))); note(`B2 -> ${r.code} attacks=${h.attacks.length}`);
    expect(h.attacks.length).toBe(0);
  });
  it("B3 INVALID item argument: plan.item that is not a huntable animal must be refused, not silently replaced by another animal", async () => {
    const substituted: string[] = [];
    for (const item of ["villager", "wolf", "iron_golem", "player", "horse", "", "constructor", "__proto__"]) {
      const h = setup(); h.spawn(7, "cow", 3, 2);
      const r = must(await run(h.fx, plan("huntAnimal", { item })));
      note(`B3 item=${JSON.stringify(item)} with a cow in sight -> success=${r.success} code=${r.code} attacks=${h.attacks.length}`);
      if (h.attacks.length > 0) substituted.push(item);
    }
    expect(substituted, "items that were silently replaced by an attack on a different animal").toEqual([]);
  }, 120_000);
  it("B4 truthful attribution: a kill that yields no animal product must not be reported as food from that hunt just because an unrelated dropped item was picked up", async () => {
    const h = setup(); h.spawn(7, "cow", 3, 2); h.behaviour.dropOnKill = undefined; h.drop(500, "bread", 5, 4); // someone else's dropped bread near the kill
    const r = must(await run(h.fx, plan("huntAnimal", { item: "cow" })));
    note(`B4 -> success=${r.success} data=${JSON.stringify(r.data)} inventory beef=${h.fx.count("beef")} bread=${h.fx.count("bread")} attacks=${h.attacks.length}`);
    expect(h.fx.count("bread"), "control: the unrelated item was in fact taken").toBe(1);
    expect(r.success && r.data?.source === "hunt:cow" && h.fx.count("beef") === 0, "food that was not an animal product was recorded as hunt:cow acquisition").toBe(false);
  }, 40_000);
});

describe("C. cancellation / supersession / death during hunting", () => {
  it("C1 abort mid-hunt: CANCELLED, and not one more attack after the abort", async () => {
    const h = setup(); h.spawn(7, "cow", 2, 2); h.behaviour.kill = false;
    const c = new AbortController(); h.fx.ctx.signal = c.signal;
    const p = run(h.fx, plan("huntAnimal", { item: "cow" })); await sleep(700); c.abort(); const atAbort = h.attacks.length; const r = must(await p); await sleep(1200);
    note(`C1 -> ${r.code} attacksAtAbort=${atAbort} attacksAfter=${h.attacks.length}`);
    expect(r.success).toBe(false); expect(r.code).toBe("CANCELLED"); expect(h.attacks.length).toBe(atAbort);
  }, 40_000);
  it("C2 abort during the post-kill wait (animal dead, drop on the ground): result is not success and the drop is NOT picked up after the abort", async () => {
    const h = setup(); h.spawn(7, "cow", 2, 2); h.behaviour.dropOnKill = "beef";
    const c = new AbortController(); h.fx.ctx.signal = c.signal; h.behaviour.onAttack = () => c.abort();
    const r = must(await run(h.fx, plan("huntAnimal", { item: "cow" }))); await sleep(500);
    note(`C2 -> success=${r.success} code=${r.code} beef=${h.fx.count("beef")} pickups=${JSON.stringify(h.fx.stats.pickups)}`);
    expect(r.success, "a hunt aborted before collection was reported as completed").toBe(false); expect(h.fx.count("beef")).toBe(0);
  }, 40_000);
  it("C3 SUPERSESSION: when a newer action takes over the same bot (no abort signal), the old hunt must stop attacking", async () => {
    const h = setup(); h.spawn(7, "cow", 2, 2); h.behaviour.kill = false;
    const store = newStore();
    const first = run(h.fx, plan("huntAnimal", { item: "cow" }), store); await sleep(700);
    const second = await run(h.fx, plan("observeNearby"), store); const atSupersede = h.attacks.length; await sleep(1500);
    const after = h.attacks.length; const r1 = must(await Promise.race([first, sleep(6000).then(() => ({ success: false, code: "STILL_RUNNING" }))]));
    note(`C3 second=${must(second).code ?? "ok"} attacksAtSupersede=${atSupersede} attacks1.5sLater=${after} firstResult=${r1.code}`);
    expect(after, "the superseded hunt kept attacking").toBe(atSupersede);
  }, 60_000);
  it("C4 a stale hunt (isActionCurrent false from the start) attacks nothing", async () => {
    const h = setup(); h.spawn(7, "cow", 2, 2); h.behaviour.kill = false; h.fx.ctx.timeoutMs = 1500;
    const { huntAnimal } = await import("@civ/skills"); (h.fx.ctx as { isActionCurrent?: () => boolean }).isActionCurrent = () => false;
    const r = await huntAnimal(h.fx.ctx, "cow"); note(`C4 skill-level stale hunt -> success=${r.success} code=${r.success ? "ok" : r.code} attacks=${h.attacks.length}`);
    expect(h.attacks.length).toBe(0);
  }, 20_000);
});

describe("D. cooking: resources, fuel and cancellation", () => {
  const furnaceWindow = (opts: { delayOutput?: boolean } = {}) => {
    const calls = { putInput: [] as unknown[][], putFuel: [] as unknown[][], takeOutput: 0, takeInput: 0, takeFuel: 0, closed: 0 };
    let input: { name: string; count: number; type: number } | null = null; let fuel: typeof input = null; let output: typeof input = null;
    return { calls, make: (fx: Fx, outName: string) => {
    const slots = (fx.bot.inventory as unknown as { slots: Array<unknown> }).slots;
    const give = (name: string, count: number) => { const slot = slots.findIndex((x, i) => i >= 9 && i <= 44 && !x); const stack = { name, type: (fx.bot.registry.itemsByName[name] as { id: number }).id, count, slot, metadata: null }; fx.items.push(stack as never); slots[slot] = stack; };
    const take = (type: number, count: number) => { const st = fx.items.find((x) => x.type === type); if (!st) return; st.count -= count; if (st.count <= 0) { fx.items.splice(fx.items.indexOf(st), 1); slots[st.slot] = null; } };
    return ({
      fuelItem: () => fuel, inputItem: () => input, outputItem: () => output,
      putInput: async (type: number, _m: unknown, count: number) => { calls.putInput.push([type, count]); take(type, Math.max(0, count)); input = { name: "in", count, type }; if (!opts.delayOutput) output = { name: outName, count: 1, type: 0 }; },
      putFuel: async (type: number, _m: unknown, count: number) => { calls.putFuel.push([type, count]); take(type, Math.max(0, count)); fuel = { name: "fuel", count, type }; },
      takeOutput: async () => { calls.takeOutput += 1; give(outName, 1); output = null; },
      takeInput: async () => { calls.takeInput += 1; if (input) give(Object.keys(fx.bot.registry.itemsByName).find((k) => (fx.bot.registry.itemsByName[k] as { id: number }).id === input!.type)!, input.count); input = null; }, takeFuel: async () => { calls.takeFuel += 1; if (fuel) give(Object.keys(fx.bot.registry.itemsByName).find((k) => (fx.bot.registry.itemsByName[k] as { id: number }).id === fuel!.type)!, fuel.count); fuel = null; },
      close: () => { calls.closed += 1; },
    }); } };
  };
  const withFurnace = (inv: Array<{ name: string; count: number }>, opts: { delayOutput?: boolean } = {}) => {
    const h = setup(inv); h.fx.world.set("3,64,3", "furnace"); const w = furnaceWindow(opts);
    (h.fx.bot as unknown as { openFurnace: () => Promise<unknown> }).openFurnace = async () => w.make(h.fx, "cooked_beef");
    return { ...h, w };
  };
  it("D1 control: raw beef + coal + an observed furnace -> cooked_beef in inventory", async () => {
    const h = withFurnace([{ name: "beef", count: 1 }, { name: "coal", count: 1 }]);
    const r = must(await run(h.fx, plan("smeltItem", { item: "beef" }))); note(`D1 -> success=${r.success} code=${r.code} cooked=${h.fx.count("cooked_beef")}`);
    expect(r.success).toBe(true); expect(h.fx.count("cooked_beef")).toBe(1);
  }, 40_000);
  it("D2 no furnace observed -> WORKSTATION_UNAVAILABLE, nothing consumed, no window", async () => {
    const h = setup([{ name: "beef", count: 1 }, { name: "coal", count: 1 }]); let opened = 0; (h.fx.bot as unknown as { openFurnace: () => unknown }).openFurnace = () => { opened += 1; };
    const r = must(await run(h.fx, plan("smeltItem", { item: "beef" }))); note(`D2 -> ${r.code} retryable=${r.retryable} opened=${opened}`);
    expect(r.success).toBe(false); expect(opened).toBe(0); expect(h.fx.count("beef")).toBe(1);
  });
  it("D3 INVALID item (prototype keys / non-cookable / absent) is refused before any furnace window opens", async () => {
    const badItems: string[] = [];
    for (const item of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "stone", "cooked_beef", "", "BEEF"]) {
      const h = withFurnace([{ name: "beef", count: 1 }, { name: "coal", count: 1 }, { name: "stone", count: 1 }]);
      let r: ReturnType<typeof must> | undefined; let thrown = "";
      try { r = must(await run(h.fx, plan("smeltItem", { item }))); } catch (e) { thrown = e instanceof Error ? `${e.name}: ${e.message}` : String(e); }
      const opened = h.w.calls.putInput.length;
      note(`D3 item=${JSON.stringify(item)} -> ${thrown ? `THROWN ${thrown}` : `success=${r!.success} code=${r!.code}`} putInput=${opened}`);
      if (thrown) badItems.push(`${JSON.stringify(item)} threw ${thrown}`); if (opened > 0) badItems.push(`${JSON.stringify(item)} reached a furnace`);
    }
    expect(badItems, "items that made executePlan throw or reached a furnace").toEqual([]);
  }, 120_000);
  it("D4 INVALID count (negative, zero, fractional, NaN, Infinity, string) never reaches the furnace with a nonsensical amount", async () => {
    const bad: string[] = [];
    for (const count of [-1, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 1e9, "2" as unknown as number]) {
      const h = withFurnace([{ name: "beef", count: 1 }, { name: "coal", count: 1 }]);
      let r: ReturnType<typeof must> | undefined; let thrown = "";
      try { r = must(await run(h.fx, plan("smeltItem", { item: "beef", count }))); } catch (e) { thrown = e instanceof Error ? e.message : String(e); }
      note(`D4 count=${String(count)} -> ${thrown ? `THROWN ${thrown}` : `success=${r!.success} code=${r!.code}`} putInput=${JSON.stringify(h.w.calls.putInput)} putFuel=${JSON.stringify(h.w.calls.putFuel)}`);
      for (const [, n] of h.w.calls.putInput as Array<[number, number]>) if (!(Number.isInteger(n) && n >= 1 && n <= 1)) bad.push(`count ${String(count)} -> putInput(${n})`);
    }
    expect(bad, "nonsensical amounts that reached the furnace window").toEqual([]);
  }, 120_000);
  it("D5 abort while the furnace is cooking: CANCELLED; record what stays inside the furnace (raw input + fuel) and whether it is recovered", async () => {
    const h = withFurnace([{ name: "beef", count: 1 }, { name: "coal", count: 1 }], { delayOutput: true });
    const c = new AbortController(); h.fx.ctx.signal = c.signal;
    const p = run(h.fx, plan("smeltItem", { item: "beef" })); await sleep(900); c.abort(); const r = must(await p);
    note(`D5 -> ${r.code} putInput=${h.w.calls.putInput.length} takeInput=${h.w.calls.takeInput} takeFuel=${h.w.calls.takeFuel} closed=${h.w.calls.closed} beefLeft=${h.fx.count("beef")} coalLeft=${h.fx.count("coal")}`);
    expect(r.success).toBe(false); expect(h.w.calls.closed).toBeGreaterThan(0);
    expect(h.fx.count("beef") + h.fx.count("coal"), "raw food and fuel were left in the furnace after a cancelled cook (not returned)").toBe(2);
  }, 40_000);
  it("D6 isActionCurrent false before the furnace opens (stale action): nothing is put into the furnace", async () => {
    const h = withFurnace([{ name: "beef", count: 1 }, { name: "coal", count: 1 }]); h.fx.ctx.timeoutMs = 1500;
    const { smeltItem } = await import("@civ/skills"); (h.fx.ctx as { isActionCurrent?: () => boolean }).isActionCurrent = () => false;
    const r = await smeltItem(h.fx.ctx, "beef", "cooked_beef", 1); note(`D6 skill-level stale smelt -> success=${r.success} putInput=${h.w.calls.putInput.length}`);
    expect(h.w.calls.putInput.length).toBe(0);
  }, 20_000);
});

describe("E. planner: repeated failures must change strategy, planner and executor must agree on fuel", () => {
  const FUEL_ONLY_IN_PLANNER = ["jungle_planks", "acacia_planks", "dark_oak_planks", "mangrove_planks", "cherry_planks", "bamboo_planks"];
  it("E1 planner/executor fuel agreement: a fuel the planner counts (jungle/acacia/dark_oak/mangrove/cherry/bamboo planks) is accepted by smeltItem", async () => {
    for (const fuel of FUEL_ONLY_IN_PLANNER) {
      const planned = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 10, inventory: [{ name: "beef", count: 1 }, { name: fuel, count: 4 }] }), settlement: settlement(), assignedNeeds: [] });
      const h = setup([{ name: "beef", count: 1 }, { name: fuel, count: 4 }]); h.fx.world.set("3,64,3", "furnace");
      const r = must(await run(h.fx, plan("smeltItem", { item: "beef" })));
      note(`E1 fuel=${fuel}: planner picks ${planned.action}; executor -> ${r.code ?? "ok"} retryable=${r.retryable}`);
      if (planned.action === "smeltItem") expect(r.code, `planner chose smeltItem on ${fuel} but the executor cannot fuel with it`).not.toBe("MISSING_FUEL");
    }
  }, 120_000);
  const sequence = (mk: (n: number) => NonNullable<Parameters<typeof planCitizen>[0]["lastOutcome"]>, o: Partial<BodyObservation>, n = 8) =>
    Array.from({ length: n }, (_, i) => planCitizen({ citizenId: "citizen_atlas", observation: obs(o), settlement: settlement(), assignedNeeds: [], lastOutcome: mk(i + 1) }).action);
  it("E2 repeated smeltItem failure (no furnace / no fuel) must stop selecting smeltItem within a few ticks", () => {
    const looping: string[] = [];
    for (const code of ["WORKSTATION_UNAVAILABLE", "MISSING_FUEL", "SMELT_FAILED"]) {
      const seq = sequence((streak) => ({ task: "smelt_item", action: "smeltItem", success: false, code, streak, retryable: true } as never), { food: 10, inventory: [{ name: "beef", count: 1 }, { name: "coal", count: 1 }] });
      note(`E2 ${code} streak 1..8 -> ${seq.join(",")}`); if (seq.slice(4).includes("smeltItem")) looping.push(code);
    }
    expect(looping, "codes after which the planner still re-selects smeltItem after 5+ failures").toEqual([]);
  });
  it("E3 repeated huntAnimal failure with an animal still in sight must change strategy within a few ticks (failure recorded as hunt_animal OR as gatherFood, which now hunts)", () => {
    const looping: string[] = [];
    for (const [task, action] of [["hunt_animal", "huntAnimal"], ["acquire_food", "gatherFood"]] as const) for (const code of ["ENTITY_ESCAPED", "ATTACK_FAILED", "ENTITY_NOT_FOUND", "FOOD_NOT_ACQUIRED"]) {
      const seq = sequence((streak) => ({ task, action, success: false, code, streak, retryable: true } as never), { food: 6, nearby: [{ id: 1, name: "pig", type: "mob", hostile: false, position: { x: 1, y: 64, z: 1 }, distance: 3 }] });
      note(`E3 ${action}/${code} streak 1..8 -> ${seq.join(",")}`);
      if (seq.filter((a) => a === "huntAnimal" || a === "gatherFood").length === 8) looping.push(`${action}/${code}`);
    }
    expect(looping, "failure outcomes after which the planner re-selects hunting/gathering on all 8 ticks").toEqual([]);
  });
  it("E4 hunting never triggers when not hungry; cooking never preempts the eat reflex", () => {
    const full = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 18, inventory: [{ name: "beef", count: 1 }, { name: "coal", count: 1 }], nearby: [{ id: 1, name: "cow", type: "mob", hostile: false, position: { x: 1, y: 64, z: 1 }, distance: 3 }] }), settlement: settlement(), assignedNeeds: [] });
    const starving = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 5, inventory: [{ name: "beef", count: 1 }, { name: "coal", count: 1 }] }), settlement: settlement(), assignedNeeds: [] });
    note(`E4 food=18 -> ${full.action}; food=5 with raw+fuel -> ${starving.action}`);
    expect(["huntAnimal", "smeltItem"]).not.toContain(full.action); expect(starving.action).toBe("eatFood");
  });
  it("E5 planner never picks a prey from a non-animal observed entity (player / hostile / named non-food mob)", () => {
    const planned = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 6, nearby: [{ id: 1, name: "player", type: "player", hostile: false, position: { x: 1, y: 64, z: 1 }, distance: 3 }, { id: 2, name: "wolf", type: "mob", hostile: false, position: { x: 1, y: 64, z: 2 }, distance: 4 }, { id: 3, name: "zombie", type: "mob", hostile: true, position: { x: 1, y: 64, z: 3 }, distance: 5 }] }), settlement: settlement(), assignedNeeds: [], lastOutcome: { task: "acquire_food", action: "gatherFood", success: false, code: "FOOD_NOT_FOUND", streak: 3 } });
    note(`E5 -> ${planned.action} item=${planned.item}`); expect(planned.action).not.toBe("huntAnimal");
  });
});
