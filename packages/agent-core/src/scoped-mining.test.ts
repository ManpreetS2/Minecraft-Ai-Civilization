import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { scopedMiningSites } from "./scoped-farm.js";
import { CivilizationStore } from "./store.js";
import { scopedStorageCandidate } from "./workstations.js";

const audit = { actor: "orchestrator-config" as const, reason: "mining isolation regression" };
const ore = { x: 2, y: 64, z: 2 };
const adjacent = { x: 3, y: 64, z: 2 };
const plan = {
  goal: "mine_ore",
  task: "mine_ore",
  action: "mineOre",
  source: "planner" as const,
  reason: "selected ore",
  priority: 1,
  item: "coal_ore",
  target: ore,
};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("community ore authorization", () => {
  it("mines only the registered block and does not expose it to a rival", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      owner.registerAsset("ore", "overworld", ore);
      const chest = { x: 40, y: 64, z: 40 };
      owner.registerAsset("chest", "overworld", chest);
      expect(scopedStorageCandidate(store, "citizen_atlas", "overworld")).toEqual(chest);
      expect(scopedStorageCandidate(store, "citizen_theo", "overworld")).toBeUndefined();
      expect(scopedStorageCandidate(store, "citizen_atlas", "the_nether")).toBeUndefined();
      const fx = createMineflayerCraftFixture({
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
      });
      fx.world.set("2,64,2", "coal_ore");
      fx.world.set("3,64,2", "coal_ore");
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      setNavigationBackend(fx.nav);
      expect(scopedMiningSites(store, "citizen_theo", "overworld")).toEqual([]);
      const denied = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.code).toBe("ACCESS_DENIED");
      expect(fx.stats.digs).toEqual([]);
      fx.ctx.citizenId = "citizen_atlas";
      expect(scopedMiningSites(store, "citizen_atlas", "overworld")).toMatchObject([
        { kind: "ore", origin: ore },
      ]);
      const result = await executePlan(fx.ctx, { ...plan, count: 2 }, store, new EventBus());
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(fx.stats.digs).toEqual(["coal_ore"]);
      expect(fx.count("coal")).toBe(1);
      expect(fx.world.get(`${adjacent.x},${adjacent.y},${adjacent.z}`)).toBe("coal_ore");
      expect(store.db.prepare("SELECT count(*) AS n FROM physical_world_claims").get()).toEqual({
        n: 0,
      });
    } finally {
      store.close();
    }
  });

  it("does not create a tool or use a foreign workstation when a pickaxe is missing", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      communityPhysicalState(store)
        .forCitizen("citizen_atlas")
        .registerAsset("ore", "overworld", ore);
      const fx = createMineflayerCraftFixture({ inventory: [{ name: "oak_log", count: 8 }] });
      fx.ctx.citizenId = "citizen_atlas";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      const craft = vi.spyOn(fx.ctx.bot, "craft");
      const result = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(result.success).toBe(false);
      if (!result.success) expect(result.code).toBe("MISSING_TOOL");
      expect(craft).not.toHaveBeenCalled();
      expect(fx.stats.digs).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("cancels before digging when the block grant is revoked", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      const key = physicalBlockKey("overworld", ore);
      owner.registerAsset("ore", "overworld", ore);
      owner.grantAsset(key, "citizen_theo");
      const fx = createMineflayerCraftFixture({
        inventory: [{ name: "wooden_pickaxe", count: 1 }],
      });
      fx.world.set("2,64,2", "coal_ore");
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      let revoked = false;
      fx.ctx.bot.lookAt = async () => {
        revoked = owner.revokeAsset(key, "citizen_theo");
      };
      setNavigationBackend(fx.nav);
      const result = await executePlan(fx.ctx, plan, store, new EventBus());
      expect(revoked).toBe(true);
      expect(result.success).toBe(false);
      expect(fx.stats.digs).toEqual([]);
      expect(fx.world.get("2,64,2")).toBe("coal_ore");
    } finally {
      store.close();
    }
  });
});
