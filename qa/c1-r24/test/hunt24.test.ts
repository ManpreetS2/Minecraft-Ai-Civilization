import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { Vec3 } from "../../../packages/skills/node_modules/vec3/index.js";
import { huntAnimal } from "../../../packages/skills/src/combat.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { newStore, plan } from "../../c1-r22-food/test/harness.js";
import { boot, note, type World } from "./harness.js";

/** Phase 4 readiness: a body WITHOUT attributed collection must cause zero attacks on every reachable hunting path. */
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

function lone() {
  const fx = createMineflayerCraftFixture({ sharedWorld: createSharedCraftWorld(), start: { x: 0.5, y: 64, z: 0.5 }, trees: [] }); fx.ctx.citizenId = "citizen_atlas"; setNavigationBackend(fx.nav);
  const cow = { id: 7, name: "cow", type: "mob", position: new Vec3(1.5, 64, 0.5) }; (fx.bot.entities as Record<string, unknown>)["7"] = cow;
  const attacks: number[] = [];
  Object.assign(fx.ctx.body, { nearbyEntities: () => ((fx.bot.entities as Record<string, unknown>)["7"] ? [{ id: 7, name: "cow", type: "mob", hostile: false, position: { x: 1.5, y: 64, z: 0.5 }, distance: 1 }] : []), trackEntity: () => undefined, clearTrackedEntity: () => undefined });
  (fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => { attacks.push(e.id); delete (fx.bot.entities as Record<string, unknown>)[String(e.id)]; fx.spawnDrop("beef", 1, new Vec3(1.5, 64.25, 0.5), e.id); };
  return { fx, attacks };
}

/** Put one cow beside the primary citizen of the production demo manager. `capable` wires the fixture's provenance collector. */
function cowBeside(w: World, capable: boolean) {
  const c = w.primary; const fx = w.fx(c.record.id); const p = fx.bot.entity.position;
  for (const [k, v] of [...w.demo.world.blocks]) if (v === "sweet_berry_bush") w.demo.world.blocks.delete(k);
  const entities = fx.bot.entities as Record<string, unknown>; const attacks: number[] = [];
  const spawn = (id: number) => { entities[String(id)] = { id, name: "cow", type: "mob", position: new Vec3(p.x + 1, 64, p.z) }; };
  spawn(7);
  const seen = () => Object.values(entities).filter((e) => (e as { name?: string })?.name === "cow").map((e) => ({ id: (e as { id: number }).id, name: "cow", type: "mob", hostile: false, position: { x: p.x + 1, y: 64, z: p.z }, distance: 1 }));
  const body = c.body as unknown as { observe: () => { nearby: unknown[] }; nearbyEntities: () => unknown[]; collectHuntDrop?: unknown; trackEntity?: unknown; clearTrackedEntity?: unknown };
  const observe = body.observe.bind(body);
  Object.assign(body, { observe: () => ({ ...observe(), nearby: seen() }), nearbyEntities: seen, trackEntity: () => undefined, clearTrackedEntity: () => undefined });
  if (capable) body.collectHuntDrop = fx.collectHuntDrop;
  (fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => { attacks.push(e.id); const at = (entities[String(e.id)] as { position: InstanceType<typeof Vec3> }).position; delete entities[String(e.id)]; fx.spawnDrop("beef", 1, new Vec3(at.x, 64.25, at.z), e.id); };
  return { fx, attacks, spawn, body };
}

describe("H24: unsupported hunting performs zero attacks on every reachable path", () => {
  it("H24-1 direct skill call huntAnimal on a body without the capability", async () => {
    const h = lone(); const r = await huntAnimal(h.fx.ctx, "cow"); note(`H24-1 ${r.success ? "ok" : r.code} attacks=${h.attacks.length}`);
    expect(r.success).toBe(false); expect(h.attacks).toEqual([]);
  }, 40_000);
  it.each([["huntAnimal", "hunt_animal", "cow"], ["gatherFood", "acquire_food", undefined]] as const)("H24-2 executor action %s on a body without the capability", async (action, task, item) => {
    const h = lone(); const r = await executePlan(h.fx.ctx, plan({ goal: "survive", task, action, item }), newStore(), new EventBus()) as { success: boolean; code?: string };
    note(`H24-2 ${action} ${r.success ? "ok" : r.code} attacks=${h.attacks.length}`); expect(r.success).toBe(false); expect(h.attacks).toEqual([]);
  }, 40_000);
  it("H24-3 production AgentManager: a hungry citizen with only a cow in sight, over 12 reflex ticks, never attacks", async () => {
    const w = await boot("one_citizen");
    try {
      const h = cowBeside(w, false); h.fx.bot.food = 6; const rows: string[] = [];
      for (let i = 0; i < 12; i++) { await w.tick(); rows.push(w.outcome(w.primary)); if (!(h.fx.bot.entities as Record<string, unknown>)["7"]) h.spawn(7); }
      note(`H24-3 attacks=${h.attacks.length} ${JSON.stringify(rows)}`); expect(h.attacks).toEqual([]);
    } finally { await w.demo.close(); }
  });
  it("H24-4 production AgentManager: refusing to hunt does not swallow the citizen's other choices (model asks gather_wood with timber present)", async () => {
    const w = await boot("one_citizen");
    try {
      const h = cowBeside(w, false); w.seedTimber(w.primary.record.id); h.fx.bot.food = 16; const rows: string[] = [];
      for (let i = 0; i < 8; i++) { await w.modelTick(w.primary.record.id, { goal: "gather_wood" }); rows.push(w.outcome(w.primary)); }
      note(`H24-4 attacks=${h.attacks.length} ${JSON.stringify(rows)}`); expect(h.attacks).toEqual([]); expect(rows.some((r) => r.startsWith("mineBlock[llm]:ok"))).toBe(true);
    } finally { await w.demo.close(); }
  });
});

describe("H24 positive controls on a capability-supporting body", () => {
  it("H24-5 production AgentManager: a hungry citizen with the capability hunts, acquires the attributed drop and then eats it", async () => {
    const w = await boot("one_citizen");
    try {
      const h = cowBeside(w, true); h.fx.bot.food = 6; const rows: string[] = []; let got = 0;
      for (let i = 0; i < 6; i++) { await w.tick(); rows.push(w.outcome(w.primary)); got = Math.max(got, h.fx.count("beef")); }
      note(`H24-5 attacks=${h.attacks.length} maxBeef=${got} food=${h.fx.bot.food} ${JSON.stringify(rows)}`);
      expect(h.attacks).toEqual([7]); expect(got).toBe(1); expect(h.fx.bot.food).toBeGreaterThan(6);
    } finally { await w.demo.close(); }
  });
  it("H24-6 disconnect between the kill and the collection: no credit, nothing enters the inventory", async () => {
    const h = lone(); let calls = 0; const ac = new AbortController(); h.fx.ctx.signal = ac.signal;
    Object.assign(h.fx.ctx.body, { collectHuntDrop: async () => { calls += 1; ac.abort(); return 1; } });
    const r = await huntAnimal(h.fx.ctx, "cow"); note(`H24-6 ${r.success ? "ok" : r.code} calls=${calls} beef=${h.fx.count("beef")}`);
    expect(r.success).toBe(false); expect(h.fx.count("beef")).toBe(0);
  }, 40_000);
});

/** Successors for the original A3 / C1 / C3 controls, whose fixtures lack the capability and therefore refuse (or pass vacuously) after a safe repair. */
describe("H24 successors on a capability-supporting body, and capability-aware dispatch", () => {
  const capable = () => { const h = lone(); Object.assign(h.fx.ctx.body, { collectHuntDrop: h.fx.collectHuntDrop }); return h; };
  const gather = () => plan({ goal: "gather_food", task: "gather_food", action: "gatherFood", source: "llm", item: undefined });
  const hunt = () => plan({ goal: "survive", task: "hunt_animal", action: "huntAnimal", item: "cow" });
  const run = (h: ReturnType<typeof lone>, p: ReturnType<typeof plan>, store = newStore()) => executePlan(h.fx.ctx, p, store, new EventBus()) as Promise<{ success: boolean; code?: string }>;
  const immortal = (h: ReturnType<typeof lone>) => { (h.fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => { h.attacks.push(e.id); }; };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  it("H24-7 (successor of A3) model gather_food hunts only an observed animal on a capable body; with none it attacks nothing", async () => {
    const none = capable(); delete (none.fx.bot.entities as Record<string, unknown>)["7"];
    const r0 = await run(none, gather()); expect(r0.success).toBe(false); expect(none.attacks).toEqual([]);
    const some = capable(); const r1 = await run(some, gather()); note(`H24-7 none=${r0.code} observed=${r1.success ? "ok" : r1.code} attacks=${some.attacks}`);
    expect(r1.success).toBe(true); expect(some.attacks).toEqual([7]); expect(some.fx.count("beef")).toBe(1);
  }, 60_000);
  it("H24-8 (successor of C1) abort mid-hunt on a capable body: CANCELLED and not one more attack", async () => {
    const h = capable(); immortal(h); const ac = new AbortController(); h.fx.ctx.signal = ac.signal;
    const p = run(h, hunt()); await wait(700); ac.abort(); const at = h.attacks.length; const r = await p; await wait(1200);
    note(`H24-8 ${r.code} attacksAtAbort=${at} after=${h.attacks.length}`); expect(at).toBeGreaterThan(0); expect(r.code).toBe("CANCELLED"); expect(h.attacks.length).toBe(at);
  }, 40_000);
  it("H24-9 (successor of C3) supersession on a capable body: the old hunt stops attacking", async () => {
    const h = capable(); immortal(h); const store = newStore();
    const first = run(h, hunt(), store); await wait(700); await run(h, plan({ goal: "idle", task: "observe", action: "observeNearby" }), store); const at = h.attacks.length; await wait(1500);
    note(`H24-9 attacksAtSupersede=${at} after=${h.attacks.length}`); expect(at).toBeGreaterThan(0); expect(h.attacks.length).toBe(at); expect((await first).success).toBe(false);
  }, 40_000);
  it("H24-11 supported food still works beside an unhuntable cow: the citizen gathers and eats real berries, attacks nothing, receives nothing it did not gather", async () => {
    const w = await boot("one_citizen");
    try {
      const bushes = [...w.demo.world.blocks].filter(([, v]) => v === "sweet_berry_bush");
      const h = cowBeside(w, false); for (const [k, v] of bushes) w.demo.world.blocks.set(k, v);
      expect(h.fx.totalItems()).toBe(0); h.fx.bot.food = 6; await w.tick(); const got = h.fx.count("sweet_berries"); await w.tick();
      note(`H24-11 gathered=${got} left=${h.fx.count("sweet_berries")} food=${h.fx.bot.food} digs=${h.fx.stats.digs} attacks=${h.attacks.length}`);
      expect(got).toBe(2); expect(h.fx.stats.digs).toEqual(["sweet_berry_bush"]); expect(h.fx.count("sweet_berries")).toBe(1); expect(h.fx.bot.food).toBeGreaterThan(6); expect(h.attacks).toEqual([]);
    } finally { await w.demo.close(); }
  });
  it("H24-10 unsupported hunting is not repeatedly dispatched: over 24 ticks with only a cow, including a reconnect, at most 3 capability refusals and no attack", async () => {
    const w = await boot("one_citizen");
    try {
      const h = cowBeside(w, false); h.fx.bot.food = 6; const rows: string[] = [];
      for (let i = 0; i < 24; i++) { if (i === 12) { await w.primary.body.disconnect(); await w.tick(); await w.primary.body.connect(); } await w.tick(); rows.push(w.outcome(w.primary)); }
      const refused = rows.filter((r) => r.endsWith("COMMAND_UNAVAILABLE")).length; const hunted = rows.filter((r) => /^(huntAnimal|gatherFood).*FOOD_NOT_ACQUIRED/.test(r) && h.attacks.length > 0).length;
      note(`H24-10 attacks=${h.attacks.length} refusals=${refused}/24 ${JSON.stringify(rows.reduce<Record<string, number>>((m, r) => ((m[r] = (m[r] ?? 0) + 1), m), {}))}`);
      expect(h.attacks, `attacking hunts: ${hunted}`).toEqual([]); expect(refused).toBeLessThanOrEqual(3);
    } finally { await w.demo.close(); }
  });
});
