import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";
import { nearbyOffsets } from "./path-recovery.js";
import { occupantNear } from "./occupancy.js";

function botBlock(bot: Bot, x: number, y: number, z: number) {
  return bot.blockAt(new Vec3Class(Math.floor(x), Math.floor(y), Math.floor(z)));
}

function isAirLike(name: string | undefined, boundingBox?: string): boolean {
  if (!name || name === "air" || name === "cave_air" || name === "void_air") return true;
  if (boundingBox === "empty") return true;
  return (
    name === "short_grass" ||
    name === "grass" ||
    name === "tall_grass" ||
    name === "fern" ||
    name === "dead_bush" ||
    name.endsWith("_carpet") ||
    name === "snow"
  );
}

export function isWalkSurface(name: string | undefined): boolean {
  if (!name) return false;
  return (
    name === "dirt_path" ||
    name === "grass_path" ||
    name === "farmland" ||
    name === "soul_sand" ||
    name === "soul_soil" ||
    name === "mud" ||
    name === "muddy_mangrove_roots"
  );
}

function isHazardName(name: string | undefined): boolean {
  return Boolean(
    name &&
    (name === "lava" ||
      name === "flowing_lava" ||
      name === "fire" ||
      name === "soul_fire" ||
      name === "magma_block" ||
      name === "cactus" ||
      name === "campfire" ||
      name === "soul_campfire"),
  );
}

export function canOccupyFeet(bot: Bot, pos: Vec3): boolean {
  const feet = botBlock(bot, pos.x, pos.y, pos.z);
  if (!feet) return true;
  if (isHazardName(feet.name)) return false;
  if (isAirLike(feet.name, feet.boundingBox)) return true;
  if (isWalkSurface(feet.name)) return true;
  if (feet.name === "water" || feet.name.endsWith("_slab") || feet.name.includes("stairs"))
    return true;
  if (feet.name.endsWith("_door") || feet.name.endsWith("_gate") || feet.name.endsWith("_carpet"))
    return true;
  return feet.boundingBox !== "block";
}

export function hasHeadroom(bot: Bot, pos: Vec3): boolean {
  const head = botBlock(bot, pos.x, pos.y + 1, pos.z);
  if (!head) return true;
  if (isHazardName(head.name)) return false;
  return isAirLike(head.name, head.boundingBox) || head.boundingBox !== "block";
}

/** Jumping needs the head cell and the cell above it clear (player 1.8 tall, jump ~1.25). */
export function hasJumpHeadroom(bot: Bot, pos: Vec3): boolean {
  return hasHeadroom(bot, pos) && hasHeadroom(bot, { x: pos.x, y: pos.y + 1, z: pos.z });
}

export const BLOCK_INTERACT_REACH = 4.5;

const CROP_BLOCK_NAMES = new Set(["wheat", "carrots", "potatoes", "beetroots"]);

export function blockInteractDistance(bot: Bot, block: Vec3): number | undefined {
  const pos = bot.entity?.position;
  if (!pos) return undefined;
  const eyeY = pos.y + ((bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62);
  return Math.hypot(
    pos.x - (Math.floor(block.x) + 0.5),
    eyeY - (Math.floor(block.y) + 0.5),
    pos.z - (Math.floor(block.z) + 0.5),
  );
}

export function isWithinBlockReach(bot: Bot, block: Vec3, reach = BLOCK_INTERACT_REACH): boolean {
  const dist = blockInteractDistance(bot, block);
  return dist !== undefined && dist <= reach;
}

function isFarmPlotStanding(bot: Bot, pos: Vec3): boolean {
  const below = botBlock(bot, pos.x, pos.y - 1, pos.z);
  if (below?.name === "farmland") return true;
  const feet = botBlock(bot, pos.x, pos.y, pos.z);
  return Boolean(feet && CROP_BLOCK_NAMES.has(feet.name));
}

export function canStandOn(bot: Bot, pos: Vec3): boolean {
  const below = botBlock(bot, pos.x, pos.y - 1, pos.z);
  if (!below) return false;
  if (
    isHazardName(below.name) ||
    below.name === "air" ||
    below.name === "cave_air" ||
    below.name === "water"
  )
    return false;
  return (
    below.boundingBox === "block" || below.name.endsWith("_slab") || below.name.includes("stairs")
  );
}

export function isWalkableStanding(bot: Bot, pos: Vec3): boolean {
  return canOccupyFeet(bot, pos) && hasHeadroom(bot, pos) && canStandOn(bot, pos);
}

/** Loaded solid standing cell. Rejects unloaded, lava/magma, water, and unverified drops. */
export function isVerifiedStanding(
  bot: Bot,
  pos: Vec3,
  options: { fromY?: number; maxDrop?: number } = {},
): boolean {
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  const feet = botBlock(bot, x, y, z);
  const below = botBlock(bot, x, y - 1, z);
  const head = botBlock(bot, x, y + 1, z);
  if (!feet || !below || !head) return false;
  if (isHazardName(feet.name) || isHazardName(below.name) || isHazardName(head.name)) return false;
  if (below.name === "water" || feet.name === "water") return false;
  if (!isWalkableStanding(bot, { x, y, z })) return false;
  if (options.fromY !== undefined) {
    const maxDrop = options.maxDrop ?? 1;
    if (y < Math.floor(options.fromY) - maxDrop) return false;
  }
  return true;
}

export function interactionCandidates(bot: Bot, block: Vec3, radius = 2): Vec3[] {
  const bx = Math.floor(block.x);
  const by = Math.floor(block.y);
  const bz = Math.floor(block.z);
  const spots: Vec3[] = [];
  const seen = new Set<string>();
  for (const dy of [0, 1, -1]) {
    for (const offset of nearbyOffsets(radius)) {
      const pos = { x: bx + offset.x, y: by + dy, z: bz + offset.z };
      const key = `${pos.x},${pos.y},${pos.z}`;
      if (seen.has(key)) continue;
      if (!isWalkableStanding(bot, pos)) continue;
      seen.add(key);
      spots.push(pos);
    }
  }
  return spots;
}

export function rankedInteractionPositions(bot: Bot, block: Vec3, radius = 2): Vec3[] {
  const origin = bot.entity?.position;
  return interactionCandidates(bot, block, radius)
    .filter((pos) => !occupantNear(pos, bot.username, 0.8) && !isFarmPlotStanding(bot, pos))
    .map((pos) => {
      const dx = origin ? pos.x - origin.x : 0;
      const dy = origin ? pos.y - origin.y : 0;
      const dz = origin ? pos.z - origin.z : 0;
      return { pos, dist: dx * dx + dy * dy + dz * dz };
    })
    .sort((a, b) => a.dist - b.dist)
    .map((entry) => entry.pos);
}

export function findReachableInteractionPosition(
  bot: Bot,
  block: Vec3,
  radius = 2,
): Vec3 | undefined {
  return rankedInteractionPositions(bot, block, radius)[0];
}

/** Less than the 4.5 blocks the server allows from the eyes. */
const OVERHEAD_REACH = 4.2;

/** A block over the head and in reach, such as a log up the trunk the body stands under. No walk gets nearer to it. */
export function overheadInReach(bot: Bot, block: Vec3): boolean {
  const body = bot.entity?.position;
  if (!body || block.y < body.y + 2) return false;
  const aside = Math.hypot(block.x + 0.5 - body.x, block.z + 0.5 - body.z);
  return aside <= 1.5 && Math.hypot(aside, block.y + 0.5 - (body.y + 1.62)) <= OVERHEAD_REACH;
}

/** The leaves a drop from `block` would stay up on, or nothing when something else would hold it out of reach. */
export function leavesUnder(bot: Bot, block: Vec3): Vec3[] | undefined {
  const leaves: Vec3[] = [];
  for (let y = block.y - 1; y >= Math.floor(bot.entity.position.y) + 1; y -= 1) {
    const cell = { x: block.x, y, z: block.z };
    const under = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
    if (!under) return undefined;
    if (under.name.endsWith("_leaves")) leaves.push(cell);
    else if (under.boundingBox !== "empty") return undefined;
  }
  return leaves;
}

export function findReachableMiningPosition(bot: Bot, block: Vec3): Vec3 | undefined {
  return findReachableInteractionPosition(bot, block, 2);
}

export function findReachablePlacementPosition(bot: Bot, position: Vec3): Vec3 | undefined {
  const bx = Math.floor(position.x);
  const by = Math.floor(position.y);
  const bz = Math.floor(position.z);
  const origin = bot.entity?.position;
  const spots: Array<{ pos: Vec3; dist: number; reach: number }> = [];
  const seen = new Set<string>();
  for (let dy = -4; dy <= 1; dy += 1) {
    for (const offset of nearbyOffsets(3)) {
      const pos = { x: bx + offset.x, y: by + dy, z: bz + offset.z };
      const key = `${pos.x},${pos.y},${pos.z}`;
      if (seen.has(key)) continue;
      if (!isWalkableStanding(bot, pos)) continue;
      const reach = Math.hypot(
        pos.x + 0.5 - (bx + 0.5),
        pos.y + 1.6 - (by + 0.5),
        pos.z + 0.5 - (bz + 0.5),
      );
      if (reach > 4.5) continue;
      seen.add(key);
      const dx = origin ? pos.x - origin.x : 0;
      const ddy = origin ? pos.y - origin.y : 0;
      const dz = origin ? pos.z - origin.z : 0;
      spots.push({ pos, dist: dx * dx + ddy * ddy + dz * dz, reach });
    }
  }
  spots.sort((a, b) => a.dist - b.dist || a.reach - b.reach);
  return spots[0]?.pos ?? findReachableInteractionPosition(bot, position, 3);
}
