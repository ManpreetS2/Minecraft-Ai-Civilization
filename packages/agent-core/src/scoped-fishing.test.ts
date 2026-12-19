import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { scopedFishingSites } from "./scoped-farm.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "shore isolation regression" };
const shore = { x: 0, y: 64, z: 0 };
const plan = {
  goal: "acquire_food",
  task: "fish_shore",
  action: "fishShore",
  source: "planner" as const,
  reason: "fish at selected shore",
  priority: 1,
  target: shore,
};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("community fishing authorization", () => {
  it("requires a registered shore or explicit grant before inspecting the world", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      owner.registerAsset("shore", "overworld", shore);
      const fx = createMineflayerCraftFixture();
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      const blocks = vi.spyOn(fx.ctx.bot, "blockAt");
      expect(scopedFishingSites(store, "citizen_theo", "overworld")).toEqual([]);
      const denied = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.code).toBe("ACCESS_DENIED");
      expect(blocks).not.toHaveBeenCalled();
      owner.grantAsset(physicalBlockKey("overworld", shore), "citizen_theo");
      expect(scopedFishingSites(store, "citizen_theo", "overworld")).toMatchObject([
        { kind: "shore", origin: shore },
      ]);
      const missingRod = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(missingRod.success).toBe(false);
      if (!missingRod.success) expect(missingRod.code).toBe("MISSING_TOOL");
      owner.revokeAsset(physicalBlockKey("overworld", shore), "citizen_theo");
      expect(scopedFishingSites(store, "citizen_theo", "overworld")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("cancels before a cast if shore access is revoked during navigation", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      const key = physicalBlockKey("overworld", shore);
      owner.registerAsset("shore", "overworld", shore);
      owner.grantAsset(key, "citizen_theo");
      const fx = createMineflayerCraftFixture({
        start: { x: 5.5, y: 64, z: 0.5 },
        inventory: [{ name: "fishing_rod", count: 1 }],
      });
      fx.world.set("0,63,1", "water");
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      const fish = vi.fn();
      Object.assign(fx.ctx.bot, { fish });
      let revoked = false;
      const navigateNear: NavigationBackend["navigateNear"] = async (_bot, target) => {
        revoked = owner.revokeAsset(key, "citizen_theo");
        return ok({ position: target, distance: 1 }, 0);
      };
      setNavigationBackend({ ...fx.nav, navigateNear });
      const result = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(result.success).toBe(false);
      expect(revoked).toBe(true);
      expect(fish).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});
