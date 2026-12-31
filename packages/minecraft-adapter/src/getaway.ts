import type { Bot } from "mineflayer";
import { HOSTILE_MOB_NAMES, type Vec3 } from "@civ/shared";
import { isVerifiedStanding } from "./interaction.js";

/** How many cells are looked at. On open ground that is some 30 blocks each way. */
const MAX_CELLS = 2_500;
/** No way out leads closer to a mob than this, unless the body stands closer already. */
const MOB_REACH = 3;
/** Going anywhere has to gain at least this much. */
const MIN_GAIN = 3;
const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

const apart = (cell: Vec3, other: Vec3) =>
  Math.hypot(cell.x + 0.5 - other.x, cell.z + 0.5 - other.z);

/** Ground the body can walk to, a step up or down at a time, nearest first. Ends when `visit` says so. */
function walkGround(
  bot: Bot,
  visit: (cell: Vec3) => boolean,
  passable: (cell: Vec3) => boolean = () => true,
): void {
  const at = bot.entity?.position;
  if (!at || typeof bot.blockAt !== "function") return;
  const start = { x: Math.floor(at.x), y: Math.floor(at.y + 0.01), z: Math.floor(at.z) };
  const seen = new Set([`${start.x},${start.y},${start.z}`]);
  const queue: Vec3[] = [start];
  for (let next = 0; next < queue.length && next < MAX_CELLS; next += 1) {
    const cell = queue[next]!;
    if (visit(cell)) return;
    for (const [dx, dz] of SIDES) {
      for (const dy of [0, 1, -1]) {
        const to = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
        const key = `${to.x},${to.y},${to.z}`;
        if (seen.has(key)) break;
        if (!isVerifiedStanding(bot, to)) continue;
        seen.add(key);
        if (passable(to)) queue.push(to);
        break;
      }
    }
  }
}

/**
 * The place on foot that is soonest `distance` away from `threat` and every other hostile mob in sight, or else the one
 * furthest away, if that gains anything.
 */
export function findGetaway(bot: Bot, threat: Vec3, distance: number): Vec3 | undefined {
  const at = bot.entity?.position;
  if (!at) return undefined;
  const mobs = [
    threat,
    ...Object.values(bot.entities ?? {})
      .filter((mob) => mob?.position && HOSTILE_MOB_NAMES.has(mob.name ?? ""))
      .map((mob) => mob.position),
  ].map((mob) => ({ mob, now: Math.hypot(at.x - mob.x, at.z - mob.z) }));
  let best: Vec3 | undefined;
  let gained = Math.min(...mobs.map(({ now }) => now)) + MIN_GAIN;
  walkGround(
    bot,
    (cell) => {
      const away = Math.min(...mobs.map(({ mob }) => apart(cell, mob)));
      if (away > gained) [best, gained] = [cell, away];
      return away >= distance;
    },
    (cell) => mobs.every(({ mob, now }) => apart(cell, mob) >= Math.min(MOB_REACH, now - 1)),
  );
  return best;
}

/** The ground on foot nearest to `target`, whatever its height, if going there gets the body anywhere. */
export function findGroundTowards(bot: Bot, target: Vec3): Vec3 | undefined {
  const at = bot.entity?.position;
  if (!at) return undefined;
  let best: Vec3 | undefined;
  let left = Math.hypot(at.x - target.x, at.z - target.z) - MIN_GAIN;
  walkGround(bot, (cell) => {
    const away = apart(cell, target);
    if (away < left) [best, left] = [cell, away];
    return away < 1;
  });
  return best;
}
