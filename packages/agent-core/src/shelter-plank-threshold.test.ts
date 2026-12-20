/** #111: the shelter build places blocks while it holds any planks; it tops up wood only when the next block cannot be placed. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan, planksNeededForNext } from "./executor.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";

const craftCalls: Array<{ item: string; count: number }> = [];
vi.mock("@civ/skills", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@civ/skills")>()),
  craftItem: vi.fn(async (_ctx: unknown, item: string, count: number) => {
    craftCalls.push({ item, count });
    return { success: true, data: { item, count }, durationMs: 0 };
  }),
}));

afterEach(() => {
  craftCalls.length = 0;
  setNavigationBackend(createNavigationBackend("pathfinder"));
});

const shelterPlan = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter" as const,
  source: "planner" as const,
  reason: "shelter",
  priority: 1,
};

const crafted = [
  { name: "oak_door", count: 1 },
  { name: "chest", count: 1 },
  { name: "torch", count: 1 },
  { name: "crafting_table", count: 1 },
];

async function build(inventory: Array<{ name: string; count: number }>) {
  setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
  const store = new CivilizationStore(":memory:");
  try {
    const harness = createProductionHarness({ inventory });
    harness.seedPad({ x: 90, y: 70, z: 90 }, 80, 80, 70);
    harness.ctx.citizenId = "citizen_atlas";
    Object.assign(harness.ctx.bot, { entities: {} });
    const result = await executePlan(harness.ctx, shelterPlan, store, new EventBus());
    return { result, harness };
  } finally {
    store.close();
  }
}

describe("planksNeededForNext", () => {
  const holds =
    (...names: string[]) =>
    (name: string) =>
      names.includes(name);

  it("needs one plank for a plank cell, whatever the plank type", () => {
    expect(planksNeededForNext("oak_planks", holds())).toBe(1);
    expect(planksNeededForNext("spruce_planks", holds())).toBe(1);
  });

  it("needs the crafting cost only for a chest or table that is not already held", () => {
    expect(planksNeededForNext("chest", holds())).toBe(8);
    expect(planksNeededForNext("chest", holds("chest"))).toBe(0);
    expect(planksNeededForNext("crafting_table", holds())).toBe(4);
    expect(planksNeededForNext("crafting_table", holds("crafting_table"))).toBe(0);
  });

  it("needs no planks for a door or torch", () => {
    expect(planksNeededForNext("oak_door", holds())).toBe(0);
    expect(planksNeededForNext("torch", holds())).toBe(0);
  });
});

describe("shelter build with fewer than 8 planks", () => {
  it("places a block with 6 planks in hand instead of going to gather wood", async () => {
    const { result, harness } = await build([{ name: "oak_planks", count: 6 }, ...crafted]);
    expect(result.success).toBe(true);
    expect(harness.placeRequests.length).toBe(1);
  });

  it("places a block with a single plank in hand", async () => {
    const { result, harness } = await build([{ name: "oak_planks", count: 1 }, ...crafted]);
    expect(result.success).toBe(true);
    expect(harness.placeRequests.length).toBe(1);
  });

  it("with no planks and a log in hand it crafts planks first and places nothing yet", async () => {
    const { harness } = await build([{ name: "oak_log", count: 1 }, ...crafted]);
    expect(craftCalls).toEqual([{ item: "oak_planks", count: 1 }]);
    expect(harness.placeRequests).toEqual([]);
  });

  it("does not craft planks while it still holds planks for the next block", async () => {
    const { harness } = await build([
      { name: "oak_planks", count: 2 },
      { name: "oak_log", count: 1 },
      ...crafted,
    ]);
    expect(craftCalls).toEqual([]);
    expect(harness.placeRequests.length).toBe(1);
  });

  it("with no planks and no logs it reports the missing wood and places nothing", async () => {
    const { result, harness } = await build([...crafted]);
    expect(result.success).toBe(false);
    expect(harness.placeRequests).toEqual([]);
  });
});
