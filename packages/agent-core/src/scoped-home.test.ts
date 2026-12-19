import { afterEach, describe, expect, it } from "vitest";
import { EventBus, fail } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import type { SkillContext } from "@civ/skills";
import { WORLD_LAB_CLAIMABLE_HOMES } from "./available-homes.js";
import { executePlan } from "./executor.js";
import { observedHomeCandidates, scopedHome } from "./scoped-home.js";
import { CivilizationStore } from "./store.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";

const audit = { actor: "orchestrator-config" as const, reason: "home isolation regression" };
const home = WORLD_LAB_CLAIMABLE_HOMES[0]!;
const plan = {
  goal: "claim_home",
  task: "claim_home",
  action: "claimHome",
  source: "planner" as const,
  reason: "chosen home",
  priority: 1,
  item: home.id,
};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

function context(citizenId: string, dimension = "minecraft:overworld"): SkillContext {
  return {
    citizenId,
    body: { position: () => home.origin },
    bot: {
      game: { dimension },
      blockAt: (position: { x: number; y: number; z: number }) => ({
        name:
          position.x === home.bed.x && position.y === home.bed.y && position.z === home.bed.z
            ? "red_bed"
            : "chest",
      }),
    },
  } as unknown as SkillContext;
}

describe("community-scoped home claims", () => {
  it("does not assign a home over a rival's registered furniture or let a rival register claimed furniture", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const rival = communityPhysicalState(store).forCitizen("citizen_theo");
      expect(rival.registerAsset("chest", "overworld", home.personalChest)).toBe(true);
      const denied = await executePlan(context("citizen_atlas"), plan, store, new EventBus());
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.code).toBe("CLAIM_CONFLICT");
      expect(
        rival.grantAsset(physicalBlockKey("overworld", home.personalChest), "citizen_atlas"),
      ).toBe(true);
      expect(
        (await executePlan(context("citizen_atlas"), plan, store, new EventBus())).success,
      ).toBe(false);
      expect(rival.abandonAsset(physicalBlockKey("overworld", home.personalChest))).toBe(true);
      expect(
        (await executePlan(context("citizen_atlas"), plan, store, new EventBus())).success,
      ).toBe(true);
      expect(rival.registerAsset("chest", "overworld", home.personalChest)).toBe(false);
      expect(rival.registerAsset("bed", "overworld", home.bed)).toBe(false);
    } finally {
      store.close();
    }
  });
  it("offers only nearby homes with furnishings observed in the current dimension", () => {
    const observation = {
      username: "Atlas",
      connected: true,
      spawned: true,
      inventory: [],
      players: [],
      nearby: [],
      dimension: "minecraft:overworld",
      position: home.origin,
      nearbyStructures: [
        {
          id: home.id,
          structureType: "home",
          origin: home.origin,
          distance: 0,
          quality: "usable" as const,
        },
      ],
    };
    expect(observedHomeCandidates(observation).map((candidate) => candidate.id)).toContain(home.id);
    expect(observedHomeCandidates({ ...observation, dimension: "minecraft:the_nether" })).toEqual(
      [],
    );
    expect(observedHomeCandidates({ ...observation, position: { x: 0, y: 64, z: 0 } })).toEqual([]);
    expect(observedHomeCandidates({ ...observation, nearbyStructures: [] })).toEqual([]);
    const furniture = [
      { name: "red_bed", position: home.bed },
      { name: "chest", position: home.personalChest },
    ];
    expect(
      observedHomeCandidates({
        ...observation,
        nearbyStructures: [],
        nearbyHousingBlocks: furniture,
      }).map((candidate) => candidate.id),
    ).toContain(home.id);
    expect(
      observedHomeCandidates({
        ...observation,
        nearbyStructures: [],
        nearbyHousingBlocks: furniture.slice(0, 1),
      }),
    ).toEqual([]);
  });
  it("binds the claim to the member and revision and refuses a rival without disclosing the owner", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      expect(
        (await executePlan(context("citizen_atlas"), plan, store, new EventBus())).success,
      ).toBe(true);
      expect(scopedHome(store, "citizen_atlas", "overworld")?.homeId).toBe(home.id);
      expect(scopedHome(store, "citizen_theo", "overworld")).toBeUndefined();
      const conflict = await executePlan(context("citizen_theo"), plan, store, new EventBus());
      expect(conflict.success).toBe(false);
      if (!conflict.success) {
        expect(conflict.code).toBe("CLAIM_CONFLICT");
        expect(JSON.stringify(conflict)).not.toContain("citizen_atlas");
      }
      store.removeCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_atlas", audit);
      expect(scopedHome(store, "citizen_atlas", "overworld")).toBeUndefined();
      store.removeCommunityMember("south", "citizen_atlas", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      expect(scopedHome(store, "citizen_atlas", "overworld")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("refuses unauthenticated and wrong-dimension claims without creating a home", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const unknown = await executePlan(context("citizen_theo"), plan, store, new EventBus());
      const wrongWorld = await executePlan(
        context("citizen_atlas", "minecraft:the_nether"),
        plan,
        store,
        new EventBus(),
      );
      expect(unknown.success).toBe(false);
      expect(wrongWorld.success).toBe(false);
      expect(store.getCitizenHome("citizen_atlas")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("cancels an in-flight home journey when membership is removed", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      expect(
        (await executePlan(context("citizen_atlas"), plan, store, new EventBus())).success,
      ).toBe(true);
      let started!: () => void;
      const navigating = new Promise<void>((resolve) => {
        started = resolve;
      });
      let destination: unknown;
      const navigateToPosition: NavigationBackend["navigateToPosition"] = async (
        _bot,
        target,
        options,
      ) => {
        destination = target;
        started();
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return fail("CANCELLED", "membership removed", 0, false);
      };
      setNavigationBackend({
        name: "revocation-test",
        navigateToPosition,
      } as unknown as NavigationBackend);
      const ctx = context("citizen_atlas");
      Object.assign(ctx.bot, {
        entity: { position: { x: home.origin.x + 20, y: home.origin.y, z: home.origin.z } },
        time: { timeOfDay: 13_000 },
      });
      const journey = executePlan(
        ctx,
        { ...plan, action: "returnHome", target: { x: 0, y: 0, z: 0 } },
        store,
        new EventBus(),
      );
      await navigating;
      store.removeCommunityMember("north", "citizen_atlas", audit);
      const result = await journey;
      expect(result.success).toBe(false);
      expect(destination).toEqual(home.entrance);
      expect(scopedHome(store, "citizen_atlas", "overworld")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
