import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";
import { hasJumpHeadroom, isVerifiedStanding } from "./interaction.js";
import { headingToward, isSafeDetour } from "./hazard-nav.js";
import { installModernMovement } from "./movement-sync.js";
import { evaluateStepJump, isTwoBlockObstruction, walkOntoCell } from "./step-jump.js";
import { isTreePart, LocalTerrainMemory, terrainMemory } from "./terrain-memory.js";

function isFenceName(name: string | undefined): boolean {
  if (!name) return false;
  return name.includes("fence") || name.endsWith("_wall") || name.includes("gate");
}

export function obstacleCellFrom(origin: Vec3, heading: { dx: number; dz: number }): Vec3 {
  return {
    x: Math.floor(origin.x) + heading.dx,
    y: Math.floor(origin.y),
    z: Math.floor(origin.z) + heading.dz,
  };
}

export function segmentHitsColumn(from: Vec3, to: Vec3, obstacle: Vec3): boolean {
  const ox = Math.floor(obstacle.x);
  const oz = Math.floor(obstacle.z);
  const fx = Math.floor(from.x);
  const fz = Math.floor(from.z);
  const tx = Math.floor(to.x);
  const tz = Math.floor(to.z);
  for (let x = Math.min(fx, tx); x <= Math.max(fx, tx); x += 1) {
    for (let z = Math.min(fz, tz); z <= Math.max(fz, tz); z += 1) {
      if (x === ox && z === oz) return true;
    }
  }
  return false;
}

export function isObservedTwoBlockObstacle(memory: LocalTerrainMemory, pos: Vec3): boolean {
  const cell = memory.get(pos);
  if (!cell || cell.boundingBox !== "block") return false;
  if (isFenceName(cell.name)) return true;
  const above = memory.get({ x: cell.x, y: cell.y + 1, z: cell.z });
  const below = memory.get({ x: cell.x, y: cell.y - 1, z: cell.z });
  const solidTree = (block: { name: string; boundingBox: string } | undefined) =>
    Boolean(block && isTreePart(block.name) && block.boundingBox === "block");
  return solidTree(cell) && (solidTree(above) || solidTree(below));
}

/** Pathfinder exclusion: 100 means do not step onto a cell whose movement edge already failed. */
export function observedStepExclusion(
  bot: Bot,
  block: { position?: Vec3; name?: string } | null | undefined,
): number {
  const position = block?.position;
  if (!position) return 0;
  const memory = terrainMemory(bot);
  const pos = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
  if (memory.isDestinationBlocked(pos)) return 100;
  return 0;
}

export function planTwoBlockDetour(
  bot: Bot,
  origin: Vec3,
  heading: { dx: number; dz: number },
  memory?: LocalTerrainMemory,
): Vec3[] {
  const fy = Math.floor(origin.y);
  const fx = Math.floor(origin.x);
  const fz = Math.floor(origin.z);
  const obstacle = obstacleCellFrom(origin, heading);
  const perpendicular =
    heading.dx !== 0
      ? [
          { dx: 0, dz: 1 },
          { dx: 0, dz: -1 },
        ]
      : [
          { dx: 1, dz: 0 },
          { dx: -1, dz: 0 },
        ];
  const sides: Vec3[] = [];
  for (const dir of perpendicular) {
    const cell = { x: fx + dir.dx, y: fy, z: fz + dir.dz };
    if (segmentHitsColumn(origin, cell, obstacle)) continue;
    if (!isSafeDetour(bot, origin, cell)) continue;
    if (memory?.isEdgeBlocked(origin, cell)) continue;
    if (memory?.isDestinationBlocked(cell)) continue;
    sides.push(cell);
  }
  sides.sort((a, b) => {
    const aheadA = { x: a.x + heading.dx, y: a.y, z: a.z + heading.dz };
    const aheadB = { x: b.x + heading.dx, y: b.y, z: b.z + heading.dz };
    const openA = isVerifiedStanding(bot, aheadA, { fromY: fy, maxDrop: 0 }) ? 0 : 1;
    const openB = isVerifiedStanding(bot, aheadB, { fromY: fy, maxDrop: 0 }) ? 0 : 1;
    return openA - openB;
  });
  return sides;
}

export type TwoBlockRecovery =
  | { action: "none" }
  | { action: "detour"; side: Vec3; obstacle: string; obstacleCell: Vec3 }
  | { action: "blocked"; reason: string; obstacle: string; obstacleCell: Vec3 };

export function twoBlockRecovery(
  bot: Bot,
  target: Vec3,
  memory?: LocalTerrainMemory,
): TwoBlockRecovery {
  const here = bot.entity?.position;
  if (!here) return { action: "none" };
  const jump = evaluateStepJump(bot, target);
  if (jump.ok) return { action: "none" };
  if (jump.reason.includes("door")) return { action: "none" };
  if (!isTwoBlockObstruction(jump)) return { action: "none" };
  const heading = headingToward(here, target);
  const obstacleCell = obstacleCellFrom(here, heading);
  const store = memory ?? terrainMemory(bot);
  store.markEdgeBlocked(here, obstacleCell, jump.reason, jump.obstacle ?? "solid");
  const sides = planTwoBlockDetour(bot, here, heading, store);
  if (sides[0]) {
    return { action: "detour", side: sides[0], obstacle: jump.obstacle ?? "solid", obstacleCell };
  }
  return {
    action: "blocked",
    reason: `two-block ${jump.obstacle ?? "obstacle"} at ${obstacleCell.x},${obstacleCell.y},${obstacleCell.z}; no verified around`,
    obstacle: jump.obstacle ?? "solid",
    obstacleCell,
  };
}

export type TakeoffHeadroomRecovery = "moved" | "cleared" | "none";

/**
 * No two-block headroom at takeoff (e.g. under a tree canopy): step to a neighbouring standable cell
 * that has headroom, else dig a single natural leaf block overhead. Never digs anything but
 * natural (non-persistent) leaves.
 */
export async function recoverTakeoffHeadroom(
  bot: Bot,
  target: Vec3,
  memory?: LocalTerrainMemory,
  signal?: AbortSignal,
): Promise<TakeoffHeadroomRecovery> {
  const here = bot.entity?.position;
  if (!here) return "none";
  const store = memory ?? terrainMemory(bot);
  const fx = Math.floor(here.x);
  const fy = Math.floor(here.y);
  const fz = Math.floor(here.z);
  const sides = [
    { dx: 1, dz: 0 },
    { dx: -1, dz: 0 },
    { dx: 0, dz: 1 },
    { dx: 0, dz: -1 },
  ]
    .map((dir) => ({ x: fx + dir.dx, y: fy, z: fz + dir.dz }))
    .filter(
      (cell) =>
        isVerifiedStanding(bot, cell, { fromY: here.y, maxDrop: 0 }) &&
        hasJumpHeadroom(bot, cell) &&
        !store.isEdgeBlocked(here, cell),
    )
    .sort(
      (a, b) =>
        Math.hypot(a.x - target.x, a.z - target.z) - Math.hypot(b.x - target.x, b.z - target.z),
    );
  for (const side of sides) {
    const stepped = await stepToStandingCell(bot, side, signal);
    if (signal?.aborted) return "none";
    if (stepped.moved) return "moved";
    store.markEdgeBlocked(here, side, "headroom side-step did not move", "headroom");
  }
  for (const dy of [2, 1]) {
    const block = bot.blockAt(new Vec3Class(fx, fy + dy, fz));
    if (!block || !block.name.endsWith("_leaves")) continue;
    // Player-placed leaves carry persistent=true: those belong to someone's build, never dig them.
    if (isPlacedLeaf(block)) continue;
    if (signal?.aborted) return "none";
    try {
      await bot.dig(block, true);
    } catch {
      continue;
    }
    store.invalidateAt({ x: fx, y: fy + dy, z: fz });
    if (hasJumpHeadroom(bot, { x: fx, y: fy, z: fz })) return "cleared";
  }
  return "none";
}

function isPlacedLeaf(block: { getProperties?: () => Record<string, unknown> }): boolean {
  let persistent: unknown;
  try {
    persistent = block.getProperties?.()?.persistent;
  } catch {
    return true;
  }
  return persistent === true || persistent === "true";
}

export async function stepToStandingCell(
  bot: Bot,
  dest: Vec3,
  signal?: AbortSignal,
  options: { maxDrop?: number } = {},
): Promise<{ moved: boolean; position: Vec3 | undefined }> {
  const live = bot.entity?.position;
  if (!live) return { moved: false, position: undefined };
  const start = { x: live.x, y: live.y, z: live.z };
  if (signal?.aborted) {
    return { moved: false, position: { x: start.x, y: start.y, z: start.z } };
  }
  const maxDrop = options.maxDrop ?? 0;
  if (!isVerifiedStanding(bot, dest, { fromY: start.y, maxDrop })) {
    return { moved: false, position: { x: start.x, y: start.y, z: start.z } };
  }
  const tx = Math.floor(dest.x) + 0.5;
  const tz = Math.floor(dest.z) + 0.5;
  try {
    await bot.lookAt(new Vec3Class(tx, start.y + 1, tz), true);
  } catch {
    // yaw already set
  }
  installModernMovement(bot);
  if (!signal?.aborted) await walkOntoCell(bot, "forward", dest);
  const pos = bot.entity?.position
    ? { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }
    : undefined;
  if (!pos) return { moved: false, position: undefined };
  const closer = Math.hypot(pos.x - tx, pos.z - tz) + 0.15 < Math.hypot(start.x - tx, start.z - tz);
  const changedCell =
    Math.floor(pos.x) !== Math.floor(start.x) || Math.floor(pos.z) !== Math.floor(start.z);
  return { moved: closer || changedCell, position: pos };
}
