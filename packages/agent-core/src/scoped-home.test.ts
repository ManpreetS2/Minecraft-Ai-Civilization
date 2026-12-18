import { describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { WORLD_LAB_CLAIMABLE_HOMES } from "./available-homes.js";
import { executePlan } from "./executor.js";
import { observedHomeCandidates, scopedHome } from "./scoped-home.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "home isolation regression" };
const home = WORLD_LAB_CLAIMABLE_HOMES[0]!;
const plan = { goal: "claim_home", task: "claim_home", action: "claimHome", source: "planner" as const, reason: "chosen home", priority: 1, item: home.id };

function context(citizenId: string, dimension = "minecraft:overworld"): SkillContext {
  return {
    citizenId,
    body: { position: () => home.origin },
    bot: {
      game: { dimension },
      blockAt: (position: { x: number; y: number; z: number }) => ({
        name: position.x === home.bed.x && position.y === home.bed.y && position.z === home.bed.z ? "red_bed" : "chest",
      }),
    },
  } as unknown as SkillContext;
}

describe("community-scoped home claims", () => {
  it("offers only nearby homes with furnishings observed in the current dimension", () => {
    const observation = { username: "Atlas", connected: true, spawned: true, inventory: [], players: [], nearby: [], dimension: "minecraft:overworld", position: home.origin, nearbyStructures: [{ id: home.id, structureType: "home", origin: home.origin, distance: 0, quality: "usable" as const }] };
    expect(observedHomeCandidates(observation).map((candidate) => candidate.id)).toContain(home.id);
    expect(observedHomeCandidates({ ...observation, dimension: "minecraft:the_nether" })).toEqual([]);
    expect(observedHomeCandidates({ ...observation, position: { x: 0, y: 64, z: 0 } })).toEqual([]);
    expect(observedHomeCandidates({ ...observation, nearbyStructures: [] })).toEqual([]);
  });
  it("binds the claim to the member and revision and refuses a rival without disclosing the owner", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      expect((await executePlan(context("citizen_atlas"), plan, store, new EventBus())).success).toBe(true);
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
    } finally { store.close(); }
  });

  it("refuses unauthenticated and wrong-dimension claims without creating a home", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const unknown = await executePlan(context("citizen_theo"), plan, store, new EventBus());
      const wrongWorld = await executePlan(context("citizen_atlas", "minecraft:the_nether"), plan, store, new EventBus());
      expect(unknown.success).toBe(false);
      expect(wrongWorld.success).toBe(false);
      expect(store.getCitizenHome("citizen_atlas")).toBeUndefined();
    } finally { store.close(); }
  });
});
