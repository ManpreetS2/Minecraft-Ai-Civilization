import { plotCells } from "@civ/skills";
import type { Vec3 } from "@civ/shared";
import {
  communityPhysicalState,
  physicalBlockKey,
  physicalScopeOf,
} from "./community-physical-state.js";
import type { DiscoveredSite } from "./discovered-sites.js";
import type { CivilizationStore } from "./store.js";

/** Only explicitly authorized, complete plots become planner knowledge. */
export function scopedFarmSites(
  store: CivilizationStore,
  citizenId: string,
  rawDimension: string | undefined,
): DiscoveredSite[] {
  if (!rawDimension || !store.getCitizen(citizenId)) return [];
  const community = physicalScopeOf(store, citizenId);
  const dimension = rawDimension.replace(/^minecraft:/, "");
  const physical = communityPhysicalState(store).forCitizen(citizenId);
  const assets = physical.accessibleAssets().filter((asset) => asset.kind === "farm");
  const permitted = store.db
    .prepare(`SELECT 1 FROM physical_assets a WHERE a.resource_key=? AND a.kind='farm' AND
    ((a.community_id=? AND a.owner_id=?) OR EXISTS (SELECT 1 FROM physical_asset_grants g WHERE g.resource_key=a.resource_key AND g.citizen_id=?))`);
  const cells = assets.filter(
    (asset) =>
      asset.key === physicalBlockKey(dimension, asset.position) &&
      permitted.get(asset.key, community, citizenId, citizenId),
  );
  const keys = new Set(cells.map((cell) => cell.key));
  return cells
    .filter((candidate) =>
      plotCells(candidate.position, 3).every((cell: Vec3) =>
        keys.has(physicalBlockKey(dimension, cell)),
      ),
    )
    .map((candidate) => ({
      kind: "farm",
      origin: candidate.position,
      citizenId,
      seenAt: new Date().toISOString(),
    }));
}

/** A shore is planner knowledge only when its recorded owner or an explicit grantee can use it. */
export function scopedFishingSites(
  store: CivilizationStore,
  citizenId: string,
  rawDimension: string | undefined,
): DiscoveredSite[] {
  if (!rawDimension || !store.getCitizen(citizenId)) return [];
  const community = physicalScopeOf(store, citizenId);
  const dimension = rawDimension.replace(/^minecraft:/, "");
  const physical = communityPhysicalState(store).forCitizen(citizenId);
  const permitted = store.db
    .prepare(`SELECT 1 FROM physical_assets a WHERE a.resource_key=? AND a.kind='shore' AND
    ((a.community_id=? AND a.owner_id=?) OR EXISTS (SELECT 1 FROM physical_asset_grants g WHERE g.resource_key=a.resource_key AND g.citizen_id=?))`);
  return physical
    .accessibleAssets()
    .filter(
      (asset) =>
        asset.kind === "shore" &&
        asset.key === physicalBlockKey(dimension, asset.position) &&
        permitted.get(asset.key, community, citizenId, citizenId),
    )
    .map((asset) => ({
      kind: "shore",
      origin: asset.position,
      stand: asset.position,
      citizenId,
      seenAt: new Date().toISOString(),
    }));
}

/** Ore sites identify individual authorized blocks rather than granting a search area. */
export function scopedMiningSites(
  store: CivilizationStore,
  citizenId: string,
  rawDimension: string | undefined,
): DiscoveredSite[] {
  if (!rawDimension || !store.getCitizen(citizenId)) return [];
  const community = physicalScopeOf(store, citizenId);
  const dimension = rawDimension.replace(/^minecraft:/, "");
  const physical = communityPhysicalState(store).forCitizen(citizenId);
  const permitted = store.db
    .prepare(`SELECT 1 FROM physical_assets a WHERE a.resource_key=? AND a.kind='ore' AND
    ((a.community_id=? AND a.owner_id=?) OR EXISTS (SELECT 1 FROM physical_asset_grants g WHERE g.resource_key=a.resource_key AND g.citizen_id=?))`);
  return physical
    .accessibleAssets()
    .filter(
      (asset) =>
        asset.kind === "ore" &&
        asset.key === physicalBlockKey(dimension, asset.position) &&
        permitted.get(asset.key, community, citizenId, citizenId),
    )
    .map((asset) => ({
      kind: "ore",
      origin: asset.position,
      citizenId,
      seenAt: new Date().toISOString(),
    }));
}
