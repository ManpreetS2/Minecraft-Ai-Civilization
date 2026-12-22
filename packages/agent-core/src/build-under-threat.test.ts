/**
 * Danger in the middle of a shelter build: the citizen gets safe first, then resumes or says why not.
 * The fake step lands exactly one block over; real movement, lava and water included, is covered by
 * step-overshoot.test.ts in the adapter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, type BodyObservation, type SettlementState } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { executePlan } from "./executor.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";
import { watchThreats } from "./threat-watch.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

const build: PlannedTask = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter",
  source: "planner",
  reason: "shelter",
  priority: 1,
};

type Bot = {
  entity: { position: { x: number; y: number; z: number }; yaw?: number };
  food: number;
  health: number;
  oxygenLevel?: number;
};

/** Ten ticks into a build: part of the floor is down and there is wood in hand. */
async function building() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = await loadCraftFixture({ trees: [], inventory: [{ name: "oak_log", count: 24 }] });
  setNavigationBackend(fx.nav as NavigationBackend);
  const bot = fx.bot as unknown as Bot;
  const world = (fx as unknown as { world: Map<string, string> }).world;
  // Just enough of the controls for a one-block step back.
  const held = new Set<string>();
  Object.assign(fx.bot, {
    setControlState: (key: string, on: boolean) => (on ? held.add(key) : held.delete(key)),
    clearControlStates: () => held.clear(),
    waitForTicks: async () => {
      if (!held.has("back")) return;
      const yaw = bot.entity.yaw ?? 0;
      bot.entity.position.x = Math.floor(bot.entity.position.x) + Math.round(Math.sin(yaw)) + 0.5;
      bot.entity.position.z = Math.floor(bot.entity.position.z) + Math.round(Math.cos(yaw)) + 0.5;
    },
  });
  const store = new CivilizationStore(":memory:");
  const tick = (plan = build) => executePlan(fx.ctx, plan, store, new EventBus());
  for (let i = 0; i < 10; i += 1) await tick();

  const cell = () => ({
    x: Math.floor(bot.entity.position.x),
    y: Math.floor(bot.entity.position.y),
    z: Math.floor(bot.entity.position.z),
  });
  const set = (dx: number, dy: number, dz: number, name: string) => {
    const at = cell();
    world.set(`${at.x + dx},${at.y + dy},${at.z + dz}`, name);
  };
  const nameAt = (dy: number) => {
    const at = cell();
    return world.get(`${at.x},${at.y + dy},${at.z}`);
  };
  const work = () => fx.stats.placed.length + fx.stats.craftCalls.length;
  const finish = async () => {
    let complete = false;
    const errors: string[] = [];
    for (let i = 0; i < 90 && !complete && errors.length < 3; i += 1) {
      const result = await tick();
      if (result.success) complete = (result.data as { complete?: boolean }).complete === true;
      else errors.push(`${result.code}: ${result.error}`);
    }
    return { complete, errors };
  };
  return { fx, bot, store, world, tick, set, nameAt, cell, work, finish };
}

const NEIGHBOURS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

describe("danger during a shelter build", () => {
  it.each(["fire", "lava", "soul_fire"])(
    "steps out of %s before doing more work",
    async (name) => {
      const t = await building();
      const before = t.cell();
      t.set(0, 0, 0, name);
      expect((await t.tick()).success).toBe(true);
      expect(t.cell()).not.toEqual(before);
      expect(t.nameAt(0)).not.toBe(name);
      // It burns out; a fire left on a planned cell would rightly stop the build there.
      t.world.delete(`${before.x},${before.y},${before.z}`);
      expect((await t.finish()).errors).toEqual([]);
      t.store.close();
    },
    30_000,
  );

  it("steps off magma before doing more work", async () => {
    const t = await building();
    const before = t.cell();
    t.set(0, -1, 0, "magma_block");
    expect((await t.tick()).success).toBe(true);
    expect(t.cell()).not.toEqual(before);
    t.store.close();
  }, 30_000);

  it("does nothing else and says why when there is no way out of a fire", async () => {
    const t = await building();
    t.set(0, 0, 0, "fire");
    for (const [dx, dz] of NEIGHBOURS) t.set(dx, 0, dz, "lava");
    const before = t.work();
    const result = await t.tick();
    expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    expect(t.work()).toBe(before);
    t.store.close();
  }, 30_000);

  it("steps out of water over its head when short of air", async () => {
    const t = await building();
    const before = t.cell();
    t.set(0, 0, 0, "water");
    t.set(0, 1, 0, "water");
    t.bot.oxygenLevel = 3;
    expect((await t.tick()).success).toBe(true);
    expect(t.cell()).not.toEqual(before);
    t.store.close();
  }, 30_000);

  it("stops and says why when short of air with water all round", async () => {
    const t = await building();
    for (const dy of [0, 1]) {
      t.set(0, dy, 0, "water");
      for (const [dx, dz] of NEIGHBOURS) t.set(dx, dy, dz, "water");
    }
    t.bot.oxygenLevel = 3;
    const before = t.work();
    const result = await t.tick();
    expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    expect(t.work()).toBe(before);
    t.store.close();
  }, 30_000);

  it.each(["kelp", "seagrass", "tall_seagrass"])(
    "counts %s as water over its head",
    async (weed) => {
      const t = await building();
      const before = t.cell();
      t.set(0, 0, 0, "water");
      t.set(0, 1, 0, weed);
      t.bot.oxygenLevel = 3;
      expect((await t.tick()).success).toBe(true);
      expect(t.cell()).not.toEqual(before);
      t.store.close();
    },
    30_000,
  );

  it("reports a cancelled action as cancelled, not as a hazard", async () => {
    const t = await building();
    t.set(0, 0, 0, "fire");
    const abort = new AbortController();
    abort.abort();
    t.fx.ctx.signal = abort.signal;
    expect(await t.tick()).toMatchObject({ success: false, code: "CANCELLED" });
    t.store.close();
  }, 30_000);

  it.each(["fire", "lava"])(
    "steps away when only the edge of its body is in %s",
    async (name) => {
      const t = await building();
      // Centre on a dry block, shoulder 0.1 into the hazard next to it.
      const at = t.cell();
      Object.assign(t.bot.entity.position, { x: at.x + 0.8, z: at.z + 0.5 });
      t.set(1, 0, 0, name);
      expect((await t.tick()).success).toBe(true);
      expect(t.cell()).not.toEqual(at);
      t.store.close();
    },
    30_000,
  );

  it("keeps building while wading with air to breathe", async () => {
    const t = await building();
    const before = t.cell();
    t.set(0, 0, 0, "water");
    expect((await t.tick()).success).toBe(true);
    expect(t.cell()).toEqual(before);
    t.store.close();
  }, 30_000);

  it.each([
    ["zombie", 3],
    ["creeper", 6],
  ])(
    "is interrupted by a %s and resumes once it has gone",
    async (name, distance) => {
      const t = await building();
      let hostiles = [{ name, hostile: true, distance }];
      const abort = new AbortController();
      const watch = watchThreats(
        { nearbyEntities: () => hostiles, getBot: () => t.bot },
        abort,
        undefined,
        5,
      );
      await vi.waitFor(() => expect(watch.tripped).toBe(true));
      t.fx.ctx.signal = abort.signal;
      const before = t.work();
      expect((await t.tick()).success).toBe(false);
      expect(t.work()).toBe(before);
      watch.stop();
      hostiles = [];
      t.fx.ctx.signal = undefined;
      expect((await t.finish()).complete).toBe(true);
      t.store.close();
    },
    30_000,
  );

  const settlement: SettlementState = {
    id: "s",
    name: "S",
    food: 0,
    wood: 0,
    stone: 0,
    beds: 0,
    housingCapacity: 0,
    tools: 0,
    shelterComplete: false,
    needs: ["NEED_HOUSING"],
  };
  const observation: BodyObservation = {
    username: "Atlas",
    connected: true,
    spawned: true,
    health: 20,
    food: 20,
    inventory: [],
    players: [],
    nearby: [],
  };
  const plan = (obs: Partial<BodyObservation>) =>
    planCitizen({
      citizenId: "citizen_atlas",
      observation: { ...observation, ...obs },
      settlement,
      assignedNeeds: ["NEED_HOUSING"],
      workRole: "build",
    });

  it("eats when the planner says so, then finishes the hut", async () => {
    const t = await building();
    t.fx.items.push({ name: "bread", count: 1 });
    const bread = t.fx.items.at(-1)! as unknown as Record<string, unknown>;
    const registry = (
      t.fx.ctx.bot as unknown as { registry: { itemsByName: Record<string, { id: number }> } }
    ).registry;
    Object.assign(bread, { type: registry.itemsByName.bread!.id, slot: 30, metadata: null });
    (t.fx.ctx.bot.inventory.slots as unknown[])[30] = bread;
    t.bot.food = 5;
    const eat = plan({ food: 5, inventory: [{ name: "bread", count: 1 }] });
    expect(eat.action).toBe("eatFood");
    expect((await t.tick(eat)).success).toBe(true);
    expect(t.bot.food).toBeGreaterThan(5);
    expect((await t.finish()).complete).toBe(true);
    t.store.close();
  }, 30_000);

  it("gives a clear reason at night with a hostile and no home, and resumes by day", async () => {
    const t = await building();
    const hostile = { name: "zombie", hostile: true, distance: 9, position: { x: 9, y: 64, z: 0 } };
    const night = plan({ isNight: true, nearby: [hostile] as BodyObservation["nearby"] });
    expect(night.action).not.toBe("buildShelter");
    if (night.action === "seekSafety") {
      expect(await t.tick(night)).toMatchObject({ success: false, code: "HOME_MISSING" });
    }
    expect((await t.finish()).complete).toBe(true);
    t.store.close();
  }, 30_000);
});
