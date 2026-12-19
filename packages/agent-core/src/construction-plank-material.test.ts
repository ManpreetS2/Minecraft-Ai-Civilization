/** A shelter build must place whichever plank type the citizen holds, not only oak. */
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { starterHut } from "./blueprint.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

const shelterPlan = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter" as const,
  source: "planner" as const,
  reason: "shelter",
  priority: 1,
};

describe("shelter wall material follows the planks in inventory", () => {
  it("places spruce plank cells when the citizen holds only spruce planks", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      const harness = createProductionHarness({
        inventory: [
          { name: "spruce_planks", count: 8 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 90, y: 70, z: 90 }, 80, 80, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });
      await executePlan(harness.ctx, shelterPlan, store, new EventBus());
      const names = [...harness.world.values()].map((block) => block.name);
      expect(names).toContain("spruce_planks");
      expect(names).not.toContain("oak_planks");
    } finally {
      store.close();
    }
  });

  it("uses oak walls when the citizen holds oak planks", () => {
    const walls = starterHut({ oak_planks: 8 }).blocks.filter((b) => b.block.endsWith("_planks"));
    expect(walls.length).toBeGreaterThan(0);
    expect(walls.every((b) => b.block === "oak_planks")).toBe(true);
  });

  it("still reports the missing material truthfully with an empty inventory", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      const harness = createProductionHarness({ inventory: [] });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });
      const result = await executePlan(harness.ctx, shelterPlan, store, new EventBus());
      expect(result.success).toBe(false);
      expect(harness.placeRequests).toEqual([]);
    } finally {
      store.close();
    }
  });
});
