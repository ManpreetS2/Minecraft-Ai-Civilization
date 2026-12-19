import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import type { SkillContext } from "@civ/skills";
import { WORLD_LAB_CLAIMABLE_HOMES } from "./available-homes.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "travel isolation regression" };
const home = WORLD_LAB_CLAIMABLE_HOMES[0]!;
const chest = { x: 40, y: 64, z: 40 };
const plan = {
  goal: "housing",
  task: "seek_housing",
  action: "travelTowardHousing",
  source: "planner" as const,
  reason: "selected housing",
  priority: 1,
  item: home.id,
  target: { x: 0, y: 0, z: 0 },
};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

function context(citizenId: string, observed: boolean): SkillContext {
  const position = { x: home.origin.x + 60, y: home.origin.y, z: home.origin.z };
  const observation = {
    username: citizenId,
    connected: true,
    spawned: true,
    dimension: "minecraft:overworld",
    position,
    inventory: [],
    players: [],
    nearby: [],
    nearbyStructures: observed
      ? [
          {
            id: home.id,
            structureType: "home",
            origin: home.origin,
            distance: 60,
            quality: "usable" as const,
          },
        ]
      : [],
  };
  return {
    citizenId,
    body: { position: () => position, observe: () => observation },
    bot: { game: { dimension: "minecraft:overworld" }, blockAt: () => ({ name: "chest" }) },
  } as unknown as SkillContext;
}

describe("scoped travel", () => {
  it("reports blocked work without starting navigation or substituting another action", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const navigateNear = vi.fn();
      setNavigationBackend({ name: "test", navigateNear } as unknown as NavigationBackend);
      const result = await executePlan(
        context("citizen_atlas", false),
        {
          ...plan,
          action: "blocked",
          reason: "missing tool",
          blocked: { code: "MISSING_TOOL", missing: "pickaxe" },
        },
        store,
        new EventBus(),
      );
      expect(result.success).toBe(false);
      if (!result.success) expect(result.code).toBe("MISSING_TOOL");
      expect(navigateNear).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
  it("travels only to the citizen's observed house and ignores a forged target", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const navigateNear: NavigationBackend["navigateNear"] = vi.fn(async (_bot, target) =>
        ok({ position: target, distance: 1 }, 0),
      );
      setNavigationBackend({ name: "test", navigateNear } as unknown as NavigationBackend);
      const denied = await executePlan(context("citizen_theo", false), plan, store, new EventBus());
      expect(denied.success).toBe(false);
      expect(navigateNear).not.toHaveBeenCalled();
      const result = await executePlan(context("citizen_atlas", true), plan, store, new EventBus());
      expect(result.success).toBe(true);
      expect(vi.mocked(navigateNear).mock.calls[0]![1]).toEqual(home.entrance);
      expect(store.getCitizenHome("citizen_atlas")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("returns only to an authorized workstation and respects explicit grants", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
      physical.registerAsset("chest", "overworld", chest);
      const navigateNear: NavigationBackend["navigateNear"] = vi.fn(async (_bot, target) =>
        ok({ position: target, distance: 1 }, 0),
      );
      setNavigationBackend({ name: "test", navigateNear } as unknown as NavigationBackend);
      const back = { ...plan, action: "returnToSettlement", task: "return_to_settlement" };
      expect(
        (await executePlan(context("citizen_theo", false), back, store, new EventBus())).success,
      ).toBe(false);
      expect(navigateNear).not.toHaveBeenCalled();
      expect(
        (await executePlan(context("citizen_atlas", false), back, store, new EventBus())).success,
      ).toBe(true);
      expect(vi.mocked(navigateNear).mock.calls[0]![1]).toEqual(chest);
      physical.grantAsset(physicalBlockKey("overworld", chest), "citizen_theo");
      expect(
        (await executePlan(context("citizen_theo", false), back, store, new EventBus())).success,
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  it("does not report travel success if membership changes during navigation", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      let started!: () => void;
      const navigating = new Promise<void>((resolve) => {
        started = resolve;
      });
      const navigateNear: NavigationBackend["navigateNear"] = async (
        _bot,
        target,
        _range,
        options,
      ) => {
        started();
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return ok({ position: target, distance: 1 }, 0);
      };
      setNavigationBackend({ name: "test", navigateNear } as unknown as NavigationBackend);
      const travel = executePlan(context("citizen_atlas", true), plan, store, new EventBus());
      await navigating;
      store.removeCommunityMember("north", "citizen_atlas", audit);
      const result = await travel;
      expect(result.success).toBe(false);
      if (!result.success) expect(result.code).toBe("CANCELLED");
    } finally {
      store.close();
    }
  });
});
