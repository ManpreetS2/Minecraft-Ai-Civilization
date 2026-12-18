import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import { createNavigationBackend, setNavigationBackend, type NavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "container revocation regression" };
const chest = { x: 12, y: 64, z: 8 };
const base = { task: "storage", goal: "storage", source: "planner" as const, reason: "storage", priority: 1, item: "oak_log", count: 1 };
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("scoped container revocation", () => {
  it.each([["depositItems", "grant"], ["withdrawItems", "membership"]] as const)("does not open a container after %s access changes during navigation", async (action, change) => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      const key = physicalBlockKey("overworld", chest);
      owner.registerAsset("chest", "overworld", chest);
      owner.grantAsset(key, "citizen_theo");
      const fx = createMineflayerCraftFixture({ inventory: [{ name: "oak_log", count: 3 }] });
      fx.world.set("12,64,8", "chest");
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      const open = vi.fn();
      Object.assign(fx.ctx.bot, { openContainer: open });
      let revoked = false;
      const navigateToInteractWithBlock: NavigationBackend["navigateToInteractWithBlock"] = async (_bot, target) => {
        revoked = change === "grant" ? owner.revokeAsset(key, "citizen_theo") : store.removeCommunityMember("south", "citizen_theo", audit);
        return ok({ position: target, distance: 1 }, 0);
      };
      setNavigationBackend({ ...fx.nav, navigateToInteractWithBlock });
      const result = await executePlan(fx.ctx, { ...base, action }, store, new EventBus());
      expect(revoked).toBe(true);
      expect(result.success).toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect(fx.count("oak_log")).toBe(3);
    } finally { store.close(); }
  });

  it("closes an opened container without inspecting or moving contents if access changes during open", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
      const key = physicalBlockKey("overworld", chest);
      owner.registerAsset("chest", "overworld", chest);
      owner.grantAsset(key, "citizen_theo");
      const fx = createMineflayerCraftFixture({ inventory: [{ name: "oak_log", count: 3 }] });
      fx.world.set("12,64,8", "chest");
      fx.ctx.citizenId = "citizen_theo";
      Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
      const close = vi.fn();
      const containerItems = vi.fn(() => []);
      const deposit = vi.fn();
      Object.assign(fx.ctx.bot, { openContainer: async () => { owner.revokeAsset(key, "citizen_theo"); return { close, containerItems, deposit }; } });
      setNavigationBackend(fx.nav);
      const result = await executePlan(fx.ctx, { ...base, action: "depositItems" }, store, new EventBus());
      expect(result.success).toBe(false);
      expect(close).toHaveBeenCalledOnce();
      expect(containerItems).not.toHaveBeenCalled();
      expect(deposit).not.toHaveBeenCalled();
      expect(fx.count("oak_log")).toBe(3);
    } finally { store.close(); }
  });
});
