/** Smoke test 5 follow-up: buildShelter must be able to finish every cell of the starter hut from wood alone. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

const shelterPlan = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter" as const,
  source: "planner" as const,
  reason: "shelter",
  priority: 1,
};

async function buildFrom(inventory: Array<{ name: string; count: number }>) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = await loadCraftFixture({ trees: [], inventory });
  setNavigationBackend(fx.nav as NavigationBackend);
  const store = new CivilizationStore(":memory:");
  const failures: string[] = [];
  let complete = false;
  try {
    for (let i = 0; i < 90 && !complete && failures.length < 3; i += 1) {
      const result = await executePlan(fx.ctx, shelterPlan, store, new EventBus());
      if (!result.success) failures.push(`${result.code}: ${result.error}`);
      else complete = (result.data as { complete?: boolean }).complete === true;
    }
  } finally {
    store.close();
  }
  return { fx, failures, complete };
}

describe("starter shelter from wood only", () => {
  it("finishes with acacia: matching door, chest and crafting table, plank where no torch", async () => {
    const { fx, failures, complete } = await buildFrom([{ name: "acacia_log", count: 24 }]);
    expect(failures).toEqual([]);
    expect(complete).toBe(true);
    const placed = fx.stats.placed.map((entry) => entry.name);
    // 41 floor/wall/roof planks plus the torch-cell stand-in.
    expect(placed.filter((name) => name === "acacia_planks")).toHaveLength(43);
    expect(placed.filter((name) => name === "acacia_door")).toHaveLength(1);
    expect(placed.filter((name) => name === "chest")).toHaveLength(1);
    // One worksite table outside the walls (for the door and chest) and the blueprint's own.
    expect(placed.filter((name) => name === "crafting_table")).toHaveLength(2);
  }, 60_000);

  it("finishes with a mix of oak and birch, as in a forest", async () => {
    const { failures, complete } = await buildFrom([
      { name: "oak_log", count: 12 },
      { name: "birch_log", count: 12 },
    ]);
    expect(failures).toEqual([]);
    expect(complete).toBe(true);
  }, 60_000);
});

/** The hut needs 65 planks (walls, door, chest, two tables), so 17 logs is the least that works. */
describe("starter shelter limits", () => {
  it("finishes with exactly enough wood", async () => {
    const { failures, complete } = await buildFrom([{ name: "oak_log", count: 17 }]);
    expect(failures).toEqual([]);
    expect(complete).toBe(true);
  }, 60_000);

  it("stops with a full inventory and spends no wood", async () => {
    const junk = Array.from({ length: 35 }, () => ({ name: "dirt", count: 64 }));
    const { fx, failures, complete } = await buildFrom([{ name: "oak_log", count: 24 }, ...junk]);
    expect(complete).toBe(false);
    expect(failures.every((failure) => failure.startsWith("INVENTORY_FULL"))).toBe(true);
    expect(fx.count("oak_log")).toBe(24);
    expect(fx.stats.placed).toEqual([]);
  }, 60_000);
});
