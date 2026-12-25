/** A chest a citizen placed for its group: members may use it, and nothing more. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  for (const store of stores.splice(0)) if (store.isOpen()) store.close();
});

function setup(path = ":memory:") {
  const store = new CivilizationStore(path);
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

  it("closes to whoever leaves, the placer too, and stays open to those who remain", () => {
    const t = setup();
    t.placer.shareWithGroup(key);
    t.store.removeCommunityMember("north", "citizen_maya", audit);
    expect(t.may("citizen_maya")).toBe(false);
    t.store.addCommunityMember("north", "citizen_maya", audit);
    expect(t.may("citizen_maya")).toBe(true);
    t.store.removeCommunityMember("north", "citizen_atlas", audit);
    expect(t.may("citizen_maya")).toBe(true);
    expect(t.may("citizen_atlas")).toBe(false);
    t.store.addCommunityMember("south", "citizen_atlas", audit);
    for (const id of ["citizen_atlas", "citizen_theo"]) expect(t.may(id), id).toBe(false);
  });

  it("is only made by a mark for its building: saved data from before shares nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-chest-"));
    try {
      const path = join(dir, "civ.sqlite");
      const before = setup(path);
      // Before the change there was no record of a group's chest; a draft of it marked every shelter's.
      before.store.db.exec("DROP TABLE IF EXISTS community_building_chests");
      before.store.db.exec(`CREATE TABLE IF NOT EXISTS physical_group_chests (
        resource_key TEXT NOT NULL, owner_id TEXT NOT NULL, PRIMARY KEY(resource_key,owner_id))`);
      before.store.db
        .prepare("INSERT OR IGNORE INTO physical_group_chests VALUES (?,?)")
        .run(key, "citizen_atlas");
      before.store.close();
      const store = new CivilizationStore(path);
      stores.push(store);
      const usable = (id: string) => communityPhysicalState(store).forCitizen(id).usableChests();
      expect(usable("citizen_maya")).toEqual([]);
      expect(usable("citizen_atlas").map((a) => a.key)).toEqual([key]);
      communityPhysicalState(store).forCitizen("citizen_atlas").shareWithGroup(key);
      expect(usable("citizen_maya").map((a) => a.key)).toEqual([key]);
    } finally {
      for (const store of stores.splice(0)) if (store.isOpen()) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("does not follow someone who leaves the group", () => {
    const t = setup();
    const bed = { x: 40, y: 64, z: 40 };
    const home = { citizenId: "citizen_atlas", dimension: "overworld", bed, origin: bed };
    expect(claimHome(t.store, { ...home, personalChest: chest }).success).toBe(true);
    t.store.removeCommunityMember("north", "citizen_atlas", audit);
    expect(t.of("citizen_atlas").usableChests()).toEqual([]);
  });
});
