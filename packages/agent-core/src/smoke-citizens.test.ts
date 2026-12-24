/** The Paper smoke fixture's citizens take the demos' path: the scoped builder, on the citizen's own project. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, type BodyObservation, type Vec3 } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { executePlan } from "./executor.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { CivilizationStore } from "./store.js";
import { checkOwnShelter, openSmokeStore, planSmokeChoice } from "./testing/smoke-citizens.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

const calm = (over: Partial<BodyObservation> = {}): BodyObservation => ({
  username: "Atlas",
  connected: true,
  spawned: true,
  health: 20,
  food: 20,
  inventory: [],
  players: [],
  nearby: [],
  ...over,
});

/** The fixture's build loop, over a simulated world. */
async function build(store: CivilizationStore) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({ inventory: [{ name: "oak_log", count: 24 }] });
  Object.assign(fx.bot, { game: { dimension: "overworld" } });
  fx.ctx.citizenId = "citizen_atlas";
  setNavigationBackend(fx.nav as NavigationBackend);
  const runtime = new SettlementRuntime();
  const events = new EventBus();
  let complete = false;
  for (let i = 0; i < 120 && !complete; i++) {
    const plan = planSmokeChoice(store, "citizen_atlas", calm(), "build_shelter");
    const result = await executePlan(fx.ctx, plan, store, events, runtime);
    complete = result.success && (result.data as { complete?: boolean }).complete === true;
  }
  const check = (hide?: Vec3) =>
    checkOwnShelter(store, "citizen_atlas", (cell) =>
      hide && cell.x === hide.x && cell.y === hide.y && cell.z === hide.z
        ? "air"
        : fx.world.get(`${cell.x},${cell.y},${cell.z}`),
    );
  return { complete, check };
}

describe("smoke fixture shelter", () => {
  it("is built by the scoped builder and checked on the citizen's own project", async () => {
    const store = openSmokeStore(":memory:", ["Atlas", "Bravo"]);
    const { complete, check } = await build(store);
    expect(complete).toBe(true);
    const found = check();
    expect(found).toMatchObject({ builder: "scoped", status: "COMPLETED", sampleMissing: [] });
    expect(found.expected).toBe(46);
    expect(found.match).toBe(46);
    // The old check read this, which the scoped builder never writes.
    expect(store.getSettlement().origin).toBeUndefined();
    // A block that is not there is noticed, and another citizen has no shelter.
    const roof = { x: found.origin!.x, y: found.origin!.y + 1, z: found.origin!.z };
    expect(check(roof)).toMatchObject({ match: 45 });
    expect(check(roof).sampleMissing[0]).toMatch(/=air$/);
    expect(checkOwnShelter(store, "citizen_bravo", () => "air")).toMatchObject({
      builder: "none",
      origin: null,
    });
    store.close();
  }, 60_000);

  it("says so when the old builder ran instead", async () => {
    const store = new CivilizationStore(":memory:");
    store.upsertCitizen({
      id: "citizen_atlas",
      name: "Atlas",
      minecraftUsername: "Atlas",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "online",
    });
    const { check } = await build(store);
    expect(check()).toMatchObject({ builder: "legacy", origin: null });
    store.close();
  }, 60_000);
});

describe("smoke fixture choices", () => {
  it("plans what the demo plans for a chosen goal, and lets a safety reflex come first", () => {
    const store = openSmokeStore(":memory:", ["Atlas"]);
    const plan = (goal?: string, over?: Partial<BodyObservation>, item?: string) =>
      planSmokeChoice(store, "citizen_atlas", calm(over), goal, item);
    expect(plan("sleep")).toMatchObject({ action: "sleepInBed", source: "llm" });
    expect(plan("craft_tools", {}, "wooden_pickaxe")).toMatchObject({
      action: "craftItem",
      item: "wooden_pickaxe",
      source: "llm",
    });
    const zombie = {
      id: 1,
      name: "zombie",
      type: "hostile",
      hostile: true,
      position: { x: 5, y: 64, z: 0 },
      distance: 5,
    };
    expect(plan("build_shelter", { nearby: [zombie] })).toMatchObject({
      action: "flee",
      source: "reflex",
    });
    expect(plan("defend", { nearby: [zombie] })).toMatchObject({ action: "attack", source: "llm" });
    expect(plan(undefined, { nearby: [zombie] })).toMatchObject({ action: "flee" });
    store.close();
  });
});
