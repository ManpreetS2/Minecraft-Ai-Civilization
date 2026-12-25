/** A chest a citizen placed for its group: members may use it, and nothing more. */
import { afterEach, describe, expect, it } from "vitest";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { assertChestAccess, claimHome } from "./homes.js";
import { assertMayUseChest } from "./property-safety.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "group chest test" };
const chest = { x: 12, y: 64, z: 8 };
const key = physicalBlockKey("overworld", chest);
const stores: CivilizationStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function setup() {
  const store = new CivilizationStore(":memory:");
  stores.push(store);
  for (const [community, ...members] of [
    ["north", "citizen_atlas", "citizen_maya"],
    ["south", "citizen_theo"],
  ] as const) {
    store.upsertCommunity(community, community, audit);
    for (const id of members) store.addCommunityMember(community, id, audit);
  }
  for (const id of ["citizen_atlas", "citizen_maya", "citizen_theo"])
    store.upsertCitizen({
      id,
      name: id,
      minecraftUsername: id,
      createdAt: new Date().toISOString(),
      status: "online",
    });
  const of = (id: string) => communityPhysicalState(store).forCitizen(id);
  const placer = of("citizen_atlas");
  expect(placer.registerAsset("chest", "overworld", chest)).toBe(true);
  const may = (id: string) =>
    assertChestAccess(store, id, chest, "communal", "overworld").success &&
    assertMayUseChest(store, id, chest, "communal", "overworld").success;
  return { store, of, placer, may };
}

describe("a group chest", () => {
  it("is private until its placer marks it as the group's", () => {
    const t = setup();
    expect(t.may("citizen_maya")).toBe(false);
    expect(t.placer.shareWithGroup(key)).toBe(true);
    expect(t.may("citizen_maya")).toBe(true);
    expect(t.may("citizen_atlas")).toBe(true);
    expect(t.may("citizen_theo")).toBe(false);
    expect(t.of("citizen_theo").usableChests()).toEqual([]);
  });

  it("gives a member use only: no break, grant, revoke or abandon", () => {
    const t = setup();
    t.placer.shareWithGroup(key);
    const mate = t.of("citizen_maya");
    expect(mate.usableChests().map((a) => a.key)).toEqual([key]);
    // The list that also permits digging stays owner-or-grant.
    expect(mate.accessibleAssets()).toEqual([]);
    expect(mate.shareWithGroup(key)).toBe(false);
    expect(mate.grantAsset(key, "citizen_theo")).toBe(false);
    expect(mate.abandonAsset(key)).toBe(false);
  });

  it("closes to a member who leaves, and to everyone else once the placer leaves", () => {
    const t = setup();
    t.placer.shareWithGroup(key);
    t.store.removeCommunityMember("north", "citizen_maya", audit);
    expect(t.may("citizen_maya")).toBe(false);
    t.store.addCommunityMember("north", "citizen_maya", audit);
    expect(t.may("citizen_maya")).toBe(true);
    t.store.removeCommunityMember("north", "citizen_atlas", audit);
    expect(t.may("citizen_maya")).toBe(false);
  });

  it("is not shared while a private chest stands beside it, where the two could be one", () => {
    const t = setup();
    t.placer.shareWithGroup(key);
    const beside = { ...chest, x: chest.x + 1 };
    expect(t.placer.registerAsset("chest", "overworld", beside)).toBe(true);
    expect(t.may("citizen_maya")).toBe(false);
    expect(t.may("citizen_atlas")).toBe(true);
    t.placer.shareWithGroup(physicalBlockKey("overworld", beside));
    expect(t.may("citizen_maya")).toBe(true);
  });

  it("is not made by a citizen with no group", () => {
    const t = setup();
    t.store.removeCommunityMember("north", "citizen_atlas", audit);
    const alone = t.of("citizen_atlas");
    const own = { x: 30, y: 64, z: 8 };
    expect(alone.registerAsset("chest", "overworld", own)).toBe(true);
    expect(alone.shareWithGroup(physicalBlockKey("overworld", own))).toBe(false);
    expect(t.of("citizen_maya").usableChests()).toEqual([]);
  });

  it("does not pass the mark to whoever registers that spot next", () => {
    const t = setup();
    t.placer.shareWithGroup(key);
    expect(t.placer.abandonAsset(key)).toBe(true);
    expect(t.of("citizen_maya").registerAsset("chest", "overworld", chest)).toBe(true);
    expect(t.may("citizen_atlas")).toBe(false);
  });
});

describe("a group chest that becomes someone's home chest", () => {
  it.each(["personalChest", "householdChest"] as const)(
    "stops being shared as a %s, and stays unshared after the owner moves out",
    (role) => {
      const t = setup();
      t.placer.shareWithGroup(key);
      const home = {
        citizenId: "citizen_atlas",
        dimension: "overworld",
        bed: { x: 40, y: 64, z: 40 },
      };
      const claimed = claimHome(t.store, { ...home, [role]: chest, origin: home.bed });
      expect(claimed.success, JSON.stringify(claimed)).toBe(true);
      expect(t.may("citizen_maya")).toBe(false);
      const moved = claimHome(t.store, {
        ...home,
        bed: { x: 80, y: 64, z: 80 },
        origin: { x: 80, y: 64, z: 80 },
        move: true,
      });
      expect(moved.success, JSON.stringify(moved)).toBe(true);
      expect(t.of("citizen_maya").usableChests()).toEqual([]);
    },
  );
});
