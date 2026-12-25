import type { HomeRecords } from "@civ/minecraft-adapter";
import { getBlueprint, rotatedFootprint } from "@civ/minecraft-knowledge";
import type { Vec3 } from "@civ/shared";
import { communityPhysicalState, physicalScopeOf } from "./community-physical-state.js";
import type { SettlementProject } from "./projects.js";
import type { CivilizationStore } from "./store.js";

const plain = (dimension: string) => dimension.replace(/^minecraft:/, "");

/** The room a planned or finished building takes up, its walls included. */
function buildingBox(json: string): { min: Vec3; max: Vec3 } | undefined {
  const project = JSON.parse(json) as Partial<SettlementProject>;
  const blueprint = project.blueprintId ? getBlueprint(project.blueprintId) : undefined;
  if (!project.site || !blueprint) return undefined;
  const { x, y, z } = project.site;
  const size = rotatedFootprint(blueprint.footprint, project.facing ?? "south");
  return {
    min: { x, y: y - 1, z },
    max: {
      x: x + size.width - 1,
      y: y + blueprint.footprint.wallHeight + 2,
      z: z + size.depth - 1,
    },
  };
}

/**
 * Whose homes and buildings stand where, for the trips of one citizen: its own and its group's, or someone else's.
 * Only for keeping trips out of other people's doors. It is not told to the citizen.
 */
export function homeRecords(
  store: CivilizationStore,
  citizenId: string,
  dimension: string,
): HomeRecords {
  const records: HomeRecords = { buildings: [], things: [] };
  const { db } = store;
  const homes = db.prepare("SELECT DISTINCT home_id FROM home_memberships WHERE status != 'left'");
  for (const { home_id: id } of homes.all() as Array<{ home_id: string }>) {
    const home = store.getHome(id);
    if (!home || plain(home.dimension) !== plain(dimension)) continue;
    const members = store.listHomeMembers(id);
    const mine = members.some((member) => member.citizenId === citizenId);
    if (home.entrance) {
      // It may be the doorway or the step in front of it.
      const { x, y, z } = home.entrance;
      records.buildings.push({
        min: { x: x - 1, y: y - 1, z: z - 1 },
        max: { x: x + 1, y: y + 1, z: z + 1 },
        mine,
      });
    }
    const cells = [home.householdChest, ...members.flatMap((m) => [m.bed, m.personalChest])];
    for (const cell of cells) if (cell) records.things.push({ cell, mine });
  }
  if (!store.hasScopedOwnership()) return records;

  communityPhysicalState(store);
  const scope = physicalScopeOf(store, citizenId);
  const personal = db.prepare("SELECT citizen_id, project_json FROM citizen_construction_projects");
  for (const row of personal.all() as Array<{ citizen_id: string; project_json: string }>) {
    const box = buildingBox(row.project_json);
    if (box) records.buildings.push({ ...box, mine: row.citizen_id === citizenId });
  }
  const shared = db.prepare("SELECT community_id, project_json FROM community_building_projects");
  for (const row of shared.all() as Array<{ community_id: string; project_json: string }>) {
    const box = buildingBox(row.project_json);
    if (box) records.buildings.push({ ...box, mine: row.community_id === scope });
  }
  const assets = db.prepare(
    `SELECT a.resource_key, a.kind, a.owner_id, a.community_id, g.resource_key IS NOT NULL AS shared
     FROM physical_assets a LEFT JOIN community_building_chests g ON g.resource_key = a.resource_key
     WHERE a.kind IN ('home', 'bed', 'chest')`,
  );
  for (const row of assets.all() as Array<{
    resource_key: string;
    kind: string;
    owner_id: string;
    community_id: string;
    shared: number;
  }>) {
    const [where, x, y, z] = JSON.parse(row.resource_key) as [string, number, number, number];
    if (plain(where) !== plain(dimension)) continue;
    const own = row.owner_id === citizenId;
    // An own chest in someone's house does not make it a home. It does not make it someone else's either.
    if (own && !row.shared && row.kind === "chest") continue;
    const mine = row.shared ? row.community_id === scope : own;
    records.things.push({ cell: { x, y, z }, mine });
  }
  return records;
}
