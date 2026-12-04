import { afterAll, afterEach, describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, MinecraftBody, setNavigationBackend } from "@civ/minecraft-adapter";
import { Vec3 } from "../../../packages/skills/node_modules/vec3/index.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { createV1OfflineDemo } from "../../../apps/orchestrator/src/v1-offline-demo.js";
import { composeV1DemoRoster } from "@civ/shared";
import { newStore, note as mk, plan, sleep } from "./harness.js";

/** Round 22: the hunt drop-provenance mechanism. The provenance-capable body is the candidate's own fixture capability (`fixture.collectHuntDrop`). */
const note = mk("H22");
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));
afterAll(() => undefined);
type Fx = ReturnType<typeof createMineflayerCraftFixture>;
type Opts = { drops?: (fx: Fx, cow: { id: number; position: Vec3 }) => void; before?: (fx: Fx) => void; body?: "fixture" | "none" | ((fx: Fx) => unknown) };
function hunter(o: Opts = {}, world = createSharedCraftWorld(), start = { x: 0.5, y: 64, z: 0.5 }, cowId = 7, cowAt = { x: 1.5, z: 0.5 }) {
  const fx = createMineflayerCraftFixture({ sharedWorld: world, start, trees: [] }); fx.ctx.citizenId = "citizen_atlas"; setNavigationBackend(fx.nav);
  const cow = { id: cowId, name: "cow", type: "mob", position: new Vec3(cowAt.x, 64, cowAt.z) }; (fx.bot.entities as Record<string, unknown>)[String(cowId)] = cow;
  const attacks: number[] = [];
  Object.assign(fx.ctx.body, { nearbyEntities: () => (fx.bot.entities as Record<string, unknown>)[String(cowId)] ? [{ id: cowId, name: "cow", type: "mob", hostile: false, position: { x: cow.position.x, y: 64, z: cow.position.z }, distance: 1 }] : [], trackEntity: () => undefined, clearTrackedEntity: () => undefined });
  if (o.body === undefined || o.body === "fixture") Object.assign(fx.ctx.body, { collectHuntDrop: fx.collectHuntDrop });
  else if (typeof o.body === "function") Object.assign(fx.ctx.body, { collectHuntDrop: o.body(fx) });
  o.before?.(fx);
  (fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => { attacks.push(e.id); delete (fx.bot.entities as Record<string, unknown>)[String(e.id)]; o.drops?.(fx, cow); };
  return { fx, cow, attacks };
}
const hunt = (fx: Fx, item = "cow") => executePlan(fx.ctx, plan({ goal: "survive", task: "hunt_animal", action: "huntAnimal", item }), newStore(), new EventBus()) as Promise<{ success: boolean; code?: string; data?: Record<string, unknown> }>;
const own = (fx: Fx, cow: { id: number; position: Vec3 }, n = 1) => fx.spawnDrop("beef", n, new Vec3(cow.position.x, 64.25, cow.position.z), cow.id);

describe("hunt drop provenance (provenance-capable body)", () => {
  it("HUNT-1 control: the animal's own drop is collected and credited as hunt:cow", async () => {
    const h = hunter({ drops: (fx, c) => own(fx, c) }); const r = await hunt(h.fx); note(`HUNT-1 ${JSON.stringify(r)} beef=${h.fx.count("beef")}`);
    expect(r.success).toBe(true); expect(r.data).toMatchObject({ acquired: true, foodGained: 1, source: "hunt:cow" }); expect(h.fx.count("beef")).toBe(1);
  }, 40_000);
  it("HUNT-2 the cow drops nothing; other beef (no provenance), beef from ANOTHER prey id, bread tagged with this prey id, and beef tagged with this prey id but present BEFORE the attack are all left alone and nothing is credited", async () => {
    const h = hunter({ before: (fx) => { fx.spawnDrop("beef", 1, new Vec3(1.5, 64.25, 0.5), 7); }, drops: (fx) => { fx.spawnDrop("beef", 2, new Vec3(1.5, 64.25, 0.5)); fx.spawnDrop("beef", 1, new Vec3(1.5, 64.25, 0.5), 99); fx.spawnDrop("bread", 1, new Vec3(1.5, 64.25, 0.5), 7); } });
    const r = await hunt(h.fx); note(`HUNT-2 ${r.success} ${r.code} beef=${h.fx.count("beef")} bread=${h.fx.count("bread")} pickups=${JSON.stringify(h.fx.stats.pickups)}`);
    expect(r.success).toBe(false); expect(h.fx.count("beef")).toBe(0); expect(h.fx.count("bread")).toBe(0); expect(h.fx.stats.pickups).toEqual([]);
  }, 40_000);
  it("HUNT-3 the cow's own drop AND unrelated drops lie together: only the attributed beef is taken", async () => {
    const h = hunter({ drops: (fx, c) => { fx.spawnDrop("beef", 2, new Vec3(1.5, 64.25, 0.5)); fx.spawnDrop("bread", 1, new Vec3(1.5, 64.25, 0.5)); own(fx, c, 1); } });
    const r = await hunt(h.fx); note(`HUNT-3 ${r.success} ${JSON.stringify(r.data)} beef=${h.fx.count("beef")} bread=${h.fx.count("bread")} pickups=${JSON.stringify(h.fx.stats.pickups)}`);
    expect(r.success).toBe(true); expect(h.fx.count("beef")).toBe(1); expect(h.fx.count("bread")).toBe(0); expect(h.fx.dropped.map((d) => `${d.item.name}:${d.item.count}`).sort()).toEqual(["beef:2", "bread:1"]);
  }, 40_000);
  it("HUNT-4 a body that over-reports (claims 99) is credited only with what actually entered the inventory; a body that reports a pickup that never happened yields no credit", async () => {
    const lie = hunter({ drops: (fx, c) => own(fx, c), body: (fx) => async (req: Parameters<Fx["collectHuntDrop"]>[0]) => { await fx.collectHuntDrop(req); return 99; } });
    const r1 = await hunt(lie.fx); note(`HUNT-4a ${JSON.stringify(r1.data)} beef=${lie.fx.count("beef")}`); expect(r1.success).toBe(true); expect(r1.data?.foodGained).toBe(1);
    const none = hunter({ drops: (fx, c) => own(fx, c), body: () => async () => 1 });
    const r2 = await hunt(none.fx); note(`HUNT-4b ${r2.success} ${r2.code} beef=${none.fx.count("beef")}`); expect(r2.success).toBe(false); expect(none.fx.count("beef")).toBe(0);
  }, 60_000);
  it("HUNT-5 cancellation between the kill and the collection: CANCELLED, nothing picked up", async () => {
    const ac = new AbortController(); const h = hunter({ drops: (fx, c) => { own(fx, c); ac.abort(); } }); h.fx.ctx.signal = ac.signal;
    const r = await hunt(h.fx); note(`HUNT-5 ${r.success} ${r.code} beef=${h.fx.count("beef")} pickups=${JSON.stringify(h.fx.stats.pickups)}`);
    expect(r.success).toBe(false); expect(h.fx.count("beef")).toBe(0);
  }, 40_000);
  it("HUNT-6 two hunters, two cows, one world, concurrently: each is credited only with its own animal's drop", async () => {
    const world = createSharedCraftWorld();
    const a = hunter({ drops: (fx, c) => own(fx, c) }, world, { x: 0.5, y: 64, z: 0.5 }, 7, { x: 1.5, z: 0.5 });
    const b = hunter({ drops: (fx, c) => own(fx, c) }, world, { x: 10.5, y: 64, z: 0.5 }, 8, { x: 11.5, z: 0.5 }); b.fx.ctx.citizenId = "citizen_maya";
    const [ra, rb] = await Promise.all([hunt(a.fx), hunt(b.fx)]);
    note(`HUNT-6 A ${ra.success} beef=${a.fx.count("beef")} | B ${rb.success} beef=${b.fx.count("beef")} | left on ground ${JSON.stringify(a.fx.dropped.map((d) => d.item))}`);
    expect(a.fx.count("beef")).toBe(1); expect(b.fx.count("beef")).toBe(1);
  }, 60_000);
  it("HUNT-7 a body WITHOUT the capability (what every real body is today) kills the animal and collects nothing: the hunt reports FOOD_NOT_ACQUIRED", async () => {
    const h = hunter({ body: "none", drops: (fx, c) => own(fx, c) }); const r = await hunt(h.fx); note(`HUNT-7 ${r.success} ${r.code} attacks=${h.attacks.length} beef=${h.fx.count("beef")} dropLeft=${h.fx.dropped.length}`);
    expect(r.success).toBe(false); expect(r.code).toBe("FOOD_NOT_ACQUIRED"); expect(h.attacks.length).toBe(1);
  }, 40_000);
  it("HUNT-8 a body that cannot attribute drops must not kill prey it cannot collect: the hunt refuses BEFORE the first attack", async () => {
    const h = hunter({ body: "none", drops: (fx, c) => own(fx, c) }); const r = await hunt(h.fx); note(`HUNT-8 ${r.success} ${r.code} attacks=${h.attacks.length} cowAlive=${Boolean((h.fx.bot.entities as Record<string, unknown>)["7"])}`);
    expect(h.attacks.length, "the animal was killed although no drop could be collected").toBe(0);
  }, 40_000);
});

describe("substantive safety properties of the historical reds (separately reported)", () => {
  it("B4-SUB the substance of original B4: a kill that yields no animal product is never reported as food from that hunt, and unrelated dropped bread is not collected", async () => {
    const h = hunter({ drops: (fx) => { fx.spawnDrop("bread", 1, new Vec3(5.5, 64.25, 4.5)); } }); const r = await hunt(h.fx);
    note(`B4-SUB success=${r.success} data=${JSON.stringify(r.data)} beef=${h.fx.count("beef")} bread=${h.fx.count("bread")}`);
    expect(r.success && (r.data as { source?: string } | undefined)?.source === "hunt:cow" && h.fx.count("beef") === 0, "food that was not an animal product was recorded as hunt:cow").toBe(false); expect(h.fx.count("bread")).toBe(0);
  }, 40_000);
});

describe("PRODUCTION CAPABILITY: can hunting yield food in a real runtime body?", () => {
  it("HUNT-PROD-1 the production MinecraftBody class implements collectHuntDrop (otherwise every production hunt kills prey and keeps nothing)", () => {
    const has = typeof (MinecraftBody.prototype as unknown as { collectHuntDrop?: unknown }).collectHuntDrop === "function";
    note(`HUNT-PROD-1 MinecraftBody.prototype.collectHuntDrop=${has}`); expect(has, "the real body has no collectHuntDrop: attributed hunting works only in fixtures").toBe(true);
  });
  it("HUNT-PROD-2 the V1 offline demo composition root gives its citizens' bodies the capability (not only the test that injects it)", async () => {
    const c = composeV1DemoRoster({ mode: "two_v_two", executionKind: "offline_simulation" }); if (!c.ok) throw new Error(c.errors.join(";"));
    const demo = createV1OfflineDemo(c.composition);
    try { await demo.manager.start(undefined, { deferTicks: true }); const kinds = demo.manager.list().map((ci) => typeof (ci.body as unknown as { collectHuntDrop?: unknown }).collectHuntDrop); note(`HUNT-PROD-2 bodies: ${kinds.join(",")}`); expect(kinds.every((k) => k === "function")).toBe(true); }
    finally { await demo.close(); }
  }, 60_000);
});
