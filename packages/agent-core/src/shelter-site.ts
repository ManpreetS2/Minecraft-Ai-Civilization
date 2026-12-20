/**
 * First shelter site: close to the citizen, on loaded solid ground, and reachable.
 * Unknown (unloaded) cells are never treated as buildable.
 */
import {
  BASIC_SHELTER_ID,
  evaluateBlueprintSite,
  getBlueprint,
  isReplaceableName,
  rotatedFootprint,
} from "@civ/minecraft-knowledge";
import type { Vec3 } from "@civ/shared";
import { starterHut, worldBlocks } from "./blueprint.js";
import { volumeHasUnknown } from "./construction-site-select.js";

export const SHELTER_SITE_RADIUS = 12;
const MIN_DISTANCE = 3;
const MAX_REACHABILITY_PROBES = 6;

/**
 * Cells the shelter will fill (floor, walls, roof) that already hold a block that cannot be
 * replaced, such as tree leaves or logs. The ground-layer site check does not see these, and
 * leaves are not replaceable, so a wall block planned there could never be placed (#113).
 */
export function obstructedBuildCells(
  origin: Vec3,
  getBlock: (pos: Vec3) => string | undefined,
): number {
  let obstructed = 0;
  for (const cell of worldBlocks(starterHut(), origin)) {
    const name = getBlock(cell.position);
    if (name !== undefined && !isReplaceableName(name)) obstructed += 1;
  }
  return obstructed;
}

export type ShelterSiteResult = { ok: true; origin: Vec3 } | { ok: false; reason: string };

export function chooseShelterSite(args: {
  from: Vec3;
  getBlock: (pos: Vec3) => string | undefined;
  isReachable: (origin: Vec3) => boolean;
}): ShelterSiteResult {
  const blueprint = getBlueprint(BASIC_SHELTER_ID);
  if (!blueprint) return { ok: false, reason: "No shelter blueprint" };
  const facing = "south";
  const size = rotatedFootprint(blueprint.footprint, facing);
  const height = blueprint.footprint.wallHeight + 1;
  const fromX = Math.floor(args.from.x);
  const fromY = Math.floor(args.from.y);
  const fromZ = Math.floor(args.from.z);

  const candidates: Array<Vec3 & { distance: number }> = [];
  for (let dx = -SHELTER_SITE_RADIUS; dx <= SHELTER_SITE_RADIUS; dx += 1) {
    for (let dz = -SHELTER_SITE_RADIUS; dz <= SHELTER_SITE_RADIUS; dz += 1) {
      const distance = Math.hypot(dx, dz);
      if (distance < MIN_DISTANCE || distance > SHELTER_SITE_RADIUS) continue;
      const origin = { x: fromX + dx, y: fromY, z: fromZ + dz };
      // Never build over the citizen's own cell.
      const onCitizen =
        fromX >= origin.x &&
        fromX < origin.x + size.width &&
        fromZ >= origin.z &&
        fromZ < origin.z + size.depth;
      if (onCitizen) continue;
      candidates.push({ ...origin, distance });
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);

  let probes = 0;
  let lastReason = "no buildable ground nearby";
  for (const candidate of candidates) {
    const origin = { x: candidate.x, y: candidate.y, z: candidate.z };
    if (volumeHasUnknown(origin, size, height, args.getBlock)) {
      lastReason = "unloaded chunks";
      continue;
    }
    const check = evaluateBlueprintSite({
      blueprint,
      origin,
      facing,
      getBlock: args.getBlock,
    });
    if (!check.ok) {
      lastReason = check.reason ?? "unsuitable ground";
      continue;
    }
    if (obstructedBuildCells(origin, args.getBlock) > 0) {
      lastReason = "tree leaves or other blocks where the walls go";
      continue;
    }
    if (probes >= MAX_REACHABILITY_PROBES) break;
    probes += 1;
    if (!args.isReachable(origin)) {
      lastReason = "no path to site";
      continue;
    }
    return { ok: true, origin };
  }
  return {
    ok: false,
    reason: `No suitable shelter site within ${SHELTER_SITE_RADIUS} blocks: ${lastReason}`,
  };
}
