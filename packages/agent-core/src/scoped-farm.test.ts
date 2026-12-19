import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import { plotCells, type SkillContext } from "@civ/skills";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";
import { scopedFarmSites } from "./scoped-farm.js";

const origin = { x: 20, y: 68, z: 240 };
const water = { x: 23, y: 68, z: 241 };
const audit = { actor: "orchestrator-config" as const, reason: "farm isolation regression" };
const plan = {
  goal: "farm",
  task: "work_farm",
  action: "workFarmPlot",
  source: "planner" as const,
  reason: "work selected plot",
  priority: 1,
  target: origin,
};

function context(citizenId: string) {
  const blockAt = vi.fn((pos: { x: number; y: number; z: number }) => {
    const position = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    if (position.x === water.x && position.y === water.y && position.z === water.z)
      return { name: "water", position };
    return position.y === origin.y
      ? { name: "farmland", position }
      : { name: "wheat", position, getProperties: () => ({ age: 3 }) };
  });
  const ctx = {
    citizenId,
    body: { position: () => origin },
    bot: {
      game: { dimension: "minecraft:overworld" },
      inventory: { items: () => [], slots: [] },
      entities: {},
      blockAt,
      findBlocks: () => [water],
    },
  } as unknown as SkillContext;
  return { ctx, blockAt };
}

describe("community farm authorization", () => {
  it("requires permission for every plot cell and keeps competing communities isolated", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      const cells = plotCells(origin, 3);
      for (const cell of cells.slice(0, -1))
        expect(owner.registerAsset("farm", "overworld", cell)).toBe(true);
      const own = context("citizen_atlas");
      expect((await executePlan(own.ctx, plan, store, new EventBus())).success).toBe(false);
      expect(own.blockAt).not.toHaveBeenCalled();
      expect(scopedFarmSites(store, "citizen_atlas", "overworld")).toEqual([]);
      expect(owner.registerAsset("farm", "overworld", cells[8]!)).toBe(true);
      expect(scopedFarmSites(store, "citizen_atlas", "overworld")).toMatchObject([
        { kind: "farm", origin },
      ]);
      expect(scopedFarmSites(store, "citizen_theo", "overworld")).toEqual([]);
      expect(scopedFarmSites(store, "citizen_atlas", "the_nether")).toEqual([]);
      const result = await executePlan(own.ctx, plan, store, new EventBus());
      expect(result.success, JSON.stringify(result)).toBe(true);
      const rival = context("citizen_theo");
      const denied = await executePlan(rival.ctx, plan, store, new EventBus());
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.code).toBe("ACCESS_DENIED");
      expect(rival.blockAt).not.toHaveBeenCalled();
      for (const cell of cells)
        expect(owner.grantAsset(physicalBlockKey("overworld", cell), "citizen_theo")).toBe(true);
      expect(scopedFarmSites(store, "citizen_theo", "overworld")).toMatchObject([
        { kind: "farm", origin },
      ]);
      expect((await executePlan(rival.ctx, plan, store, new EventBus())).success).toBe(true);
      expect(store.db.prepare("SELECT count(*) AS n FROM physical_world_claims").get()).toEqual({
        n: 0,
      });
      store.removeCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_atlas", audit);
      expect(scopedFarmSites(store, "citizen_atlas", "overworld")).toEqual([]);
      const afterMove = await executePlan(
        context("citizen_atlas").ctx,
        plan,
        store,
        new EventBus(),
      );
      expect(afterMove.success).toBe(false);
      if (!afterMove.success) expect(afterMove.code).toBe("ACCESS_DENIED");
    } finally {
      store.close();
    }
  });
});
