import { HOME_REACH } from "@civ/minecraft-adapter";
import {
  BASIC_SHELTER_ID,
  BLUEPRINT_MAX_DEPTH,
  BLUEPRINT_MAX_WIDTH,
} from "@civ/minecraft-knowledge";
import { afterEach, expect, it } from "vitest";
import { CommunityPhysicalState } from "./community-physical-state.js";
import { homeRecords } from "./home-records.js";
import { claimHome } from "./homes.js";
import { CivilizationStore } from "./store.js";

const stores: CivilizationStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const ATLAS = "citizen_atlas";
const MAYA = "citizen_maya";
const THEO = "citizen_theo";

/** Atlas and Maya are in one group, Theo is in another. */
function world() {
  const store = new CivilizationStore(":memory:");
  stores.push(store);
  const audit = { actor: "orchestrator-config" as const, reason: "test" };
  store.upsertCommunity("north", "North", audit);
  store.upsertCommunity("south", "South", audit);
  store.addCommunityMember("north", ATLAS, audit);
  store.addCommunityMember("north", MAYA, audit);
  store.addCommunityMember("south", THEO, audit);
  const physical = new CommunityPhysicalState(store);
  const as = (id: string) => physical.forCitizen(id);
  const seenBy = (id: string, dimension = "minecraft:overworld") =>
    homeRecords(store, id, dimension);
  return { store, as, seenBy };
}
const project = (x: number) =>
  JSON.stringify({ blueprintId: BASIC_SHELTER_ID, site: { x, y: 64, z: 0 }, facing: "south" });

it("has a claimed home as its members' own, and as someone else's to everyone else", () => {
  const { store, seenBy } = world();
  const bed = { x: 5, y: 64, z: 5 };
  const claimed = claimHome(store, {
    citizenId: MAYA,
    origin: { x: 4, y: 64, z: 4 },
    entrance: { x: 4, y: 64, z: 2 },
    bed,
  });
  expect(claimed.success).toBe(true);
  for (const [who, mine] of [
    [MAYA, true],
    [ATLAS, false],
    [THEO, false],
  ] as const) {
    const { doorways, things } = seenBy(who);
    expect(doorways).toEqual([{ cell: { x: 4, y: 64, z: 2 }, mine }]);
    expect(things).toEqual([{ cell: bed, mine }]);
  }
  expect(seenBy(ATLAS, "the_nether")).toEqual({ buildings: [], doorways: [], things: [] });
  store.leaveHome(MAYA);
  expect(seenBy(ATLAS)).toEqual({ buildings: [], doorways: [], things: [] });
});

it("has a citizen's building as its own only, and a building for the group as every member's", () => {
  const { as, seenBy } = world();
  as(MAYA).saveConstructionProject(project(10));
  as(MAYA).saveConstructionProject(project(30), true);
  const mine = (who: string) =>
    Object.fromEntries(seenBy(who).buildings.map((box) => [box.min.x, box.mine]));
  expect(mine(MAYA)).toEqual({ 10: true, 30: true });
  expect(mine(ATLAS)).toEqual({ 10: false, 30: true });
  expect(mine(THEO)).toEqual({ 10: false, 30: false });
});

it("has beds and chests as their owner's, and a group's chest as its members'", () => {
  const { as, seenBy } = world();
  as(MAYA).registerAsset("bed", "overworld", { x: 1, y: 64, z: 0 });
  as(MAYA).registerAsset("chest", "overworld", { x: 2, y: 64, z: 0 });
  as(MAYA).registerAsset("chest", "overworld", { x: 3, y: 64, z: 0 }, true);
  as(MAYA).registerAsset("farm", "overworld", { x: 4, y: 64, z: 0 });
  const mine = (who: string) =>
    Object.fromEntries(seenBy(who).things.map(({ cell, mine }) => [cell.x, mine]));
  // Its own chest alone says nothing: it may stand in someone else's house.
  expect(mine(MAYA)).toEqual({ 1: true, 3: true });
  expect(mine(ATLAS)).toEqual({ 1: false, 2: false, 3: true });
  expect(mine(THEO)).toEqual({ 1: false, 2: false, 3: false });
});

it("takes a home to be as large as our own building rules allow", () => {
  const corners = Math.hypot(BLUEPRINT_MAX_WIDTH - 1, BLUEPRINT_MAX_DEPTH);
  expect(HOME_REACH).toBe(Math.ceil(corners));
});
