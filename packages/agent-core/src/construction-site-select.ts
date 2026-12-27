/**
 * Phase C — intelligent construction site selection (offline-safe).
 * Unknown/unloaded cells are never treated as empty buildable space.
 */
import type { Vec3 } from "@civ/shared";
import {
  evaluateBlueprintSite,
  getBlueprint,
  isProtectedFurnitureName,
  isReplaceableName,
  rotatedFootprint,
  type Cardinal,
  type KnownStructureRecord,
  type StructureBlueprint,
} from "@civ/minecraft-knowledge";
import { blocksSiteClearing } from "@civ/skills";
import { cellClaimKey, type ClaimBoard } from "./claims.js";
import type { SettlementProject } from "./projects.js";
import type { SettlementRuntime } from "./settlement-runtime.js";

export type SiteCandidate = {
  origin: Vec3;
  facing: Cardinal;
  score: number;
  ok: boolean;
  reason?: string;
};

export type SiteSelectResult =
  | { ok: true; site: SiteCandidate; alternatives: SiteCandidate[] }
  | { ok: false; reason: string; blockers: string[]; alternatives: SiteCandidate[] };

export const GROUND_CLAIM_KIND = "construction_ground";
const GROUND_CLAIM_MS = 30 * 60_000;

function columns(origin: Vec3, size: { width: number; depth: number }, margin = 0): string[] {
  const keys: string[] = [];
  for (let dx = -margin; dx < size.width + margin; dx += 1)
    for (let dz = -margin; dz < size.depth + margin; dz += 1)
      keys.push(cellClaimKey(origin.x + dx, 0, origin.z + dz));
  return keys;
}

/**
 * Marks the whole ground of a planned structure as this citizen's site, not only its corner. A plan is invisible until
 * its first blocks stand, so without this two citizens build into each other and neither can ever finish.
 */
export function claimSiteGround(
  claims: ClaimBoard,
  citizenId: string,
  site: { blueprintId: string; origin: Vec3; facing: Cardinal },
  now?: number,
): void {
  const blueprint = getBlueprint(site.blueprintId);
  if (!blueprint) return;
  for (const key of columns(site.origin, rotatedFootprint(blueprint.footprint, site.facing)))
    claims.tryClaim(GROUND_CLAIM_KIND, key, citizenId, GROUND_CLAIM_MS, now);
}

/** How far above or below the citizen's own height the ground of a site may lie. */
const HILL = 8;

/** The spot at the height of the ground there, the one nearest to its own height. Unloaded or none: as it was. */
function onGround(spot: Vec3, getBlock: (pos: Vec3) => string | undefined): Vec3 {
  for (let step = 0; step <= 2 * HILL; step += 1) {
    const y = spot.y + (step % 2 ? 1 : -1) * Math.ceil(step / 2);
    const below = getBlock({ ...spot, y: y - 1 });
    const here = getBlock({ ...spot, y });
    if (!below || !here) continue;
    if (!isReplaceableName(below) && !/_(leaves|log)$|^water$|^lava$/.test(below))
      if (isReplaceableName(here)) return { ...spot, y };
  }
  return spot;
}

function rings(from: Vec3, radius: number): Vec3[] {
  const spots: Vec3[] = [];
  for (let ring = 4; ring <= radius; ring += 4) {
    for (let i = 0; i < 12; i += 1) {
      const angle = (i / 12) * Math.PI * 2;
      spots.push({
        x: Math.floor(from.x + Math.cos(angle) * ring),
        y: Math.floor(from.y),
        z: Math.floor(from.z + Math.sin(angle) * ring),
      });
    }
  }
  return spots;
}

export function volumeHasUnknown(
  origin: Vec3,
  size: { width: number; depth: number },
  height: number,
  getBlock: (pos: Vec3) => string | undefined,
): boolean {
  for (let dx = 0; dx < size.width; dx += 1) {
    for (let dz = 0; dz < size.depth; dz += 1) {
      for (let dy = -1; dy <= height; dy += 1) {
        if (getBlock({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz }) === undefined)
          return true;
      }
    }
  }
  return false;
}

function volumeHasProtected(
  origin: Vec3,
  size: { width: number; depth: number },
  height: number,
  getBlock: (pos: Vec3) => string | undefined,
): string | undefined {
  for (let dx = 0; dx < size.width; dx += 1) {
    for (let dz = 0; dz < size.depth; dz += 1) {
      for (let dy = 0; dy <= height; dy += 1) {
        const name = getBlock({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz });
        if (isProtectedFurnitureName(name)) return name;
      }
    }
  }
  return undefined;
}

function volumeObstruction(
  origin: Vec3,
  size: { width: number; depth: number },
  height: number,
  getBlock: (pos: Vec3) => string | undefined,
): string | undefined {
  for (let dx = 0; dx < size.width; dx += 1) {
    for (let dz = 0; dz < size.depth; dz += 1) {
      for (let dy = 0; dy <= height; dy += 1) {
        const name = getBlock({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz });
        if (blocksSiteClearing(name)) return name;
      }
    }
  }
  return undefined;
}

function overlaps(
  origin: Vec3,
  size: { width: number; depth: number },
  project: SettlementProject,
): boolean {
  if (!project.site || project.status === "FAILED") return false;
  const blueprint = getBlueprint(project.blueprintId);
  const other = blueprint
    ? rotatedFootprint(blueprint.footprint, project.facing ?? "south")
    : { width: 4, depth: 4 };
  const { x, z } = project.site;
  return (
    origin.x < x + other.width + 1 &&
    origin.x + size.width + 1 > x &&
    origin.z < z + other.depth + 1 &&
    origin.z + size.depth + 1 > z
  );
}

/**
 * Pick a construction site. Never treats undefined blocks as air.
 */
export function selectConstructionSite(args: {
  blueprint: StructureBlueprint;
  from: Vec3;
  citizenId: string;
  runtime: SettlementRuntime;
  getBlock: (pos: Vec3) => string | undefined;
  facing?: Cardinal;
  knownStructures?: KnownStructureRecord[];
  /** The citizen's other building, planned or standing: claims do not keep its own two apart. */
  otherProject?: SettlementProject;
  radius?: number;
  now?: number;
}): SiteSelectResult {
  const facing = args.facing ?? "south";
  const size = rotatedFootprint(args.blueprint.footprint, facing);
  const height = args.blueprint.footprint.wallHeight + 1;
  const blockers: string[] = [];
  const scored: SiteCandidate[] = [];

  const radius = args.radius ?? 32;
  for (const spot of rings(args.from, radius)) {
    const origin = onGround(spot, args.getBlock);
    if (volumeHasUnknown(origin, size, height, args.getBlock)) {
      continue; // never treat unloaded as empty
    }
    const protectedHit = volumeHasProtected(origin, size, height, args.getBlock);
    if (protectedHit) {
      scored.push({ origin, facing, score: 0, ok: false, reason: `protected ${protectedHit}` });
      continue;
    }
    const obstruction = volumeObstruction(origin, size, height, args.getBlock);
    if (obstruction) {
      scored.push({ origin, facing, score: 0, ok: false, reason: `blocked by ${obstruction}` });
      continue;
    }
    const key = cellClaimKey(origin.x, origin.y, origin.z);
    const owner = args.runtime.claims.ownerOf("construction_site", key, args.now);
    if (owner && owner !== args.citizenId) {
      scored.push({ origin, facing, score: 0, ok: false, reason: `site claimed by ${owner}` });
      continue;
    }
    // Another citizen's planned ground, with a cell between so that neither doorway is built shut.
    const neighbour = columns(origin, size, 1)
      .map((column) => args.runtime.claims.ownerOf(GROUND_CLAIM_KIND, column, args.now))
      .find((holder) => holder && holder !== args.citizenId);
    if (neighbour) {
      scored.push({ origin, facing, score: 0, ok: false, reason: `site claimed by ${neighbour}` });
      continue;
    }
    // Active project footprint overlap
    const active = args.runtime.project;
    const { otherProject } = args;
    if (
      (active &&
        active.status !== "COMPLETED" &&
        (active as { ownerCitizenId?: string }).ownerCitizenId !== args.citizenId &&
        overlaps(origin, size, active)) ||
      (otherProject && overlaps(origin, size, otherProject))
    ) {
      scored.push({ origin, facing, score: 0, ok: false, reason: "overlaps active project" });
      continue;
    }

    const check = evaluateBlueprintSite({
      blueprint: args.blueprint,
      origin,
      facing,
      getBlock: args.getBlock,
      knownStructures: args.knownStructures,
    });
    scored.push({
      origin,
      facing,
      score: check.score,
      ok: check.ok,
      reason: check.reason,
    });
  }

  const okSites = scored.filter((s) => s.ok).sort((a, b) => b.score - a.score);
  if (okSites.length === 0) {
    if (scored.every((s) => s.reason?.includes("claimed") || s.reason?.includes("overlaps"))) {
      blockers.push("SITE_CLAIM_CONFLICT");
    }
    blockers.push("NO_SUITABLE_SITE");
    return {
      ok: false,
      reason: `No level, open ground for it within ${radius} blocks, as far as the land is loaded`,
      blockers,
      alternatives: scored.filter((s) => !s.ok).slice(0, 5),
    };
  }
  return { ok: true, site: okSites[0]!, alternatives: okSites.slice(1, 4) };
}
