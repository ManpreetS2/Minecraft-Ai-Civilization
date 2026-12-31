import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const FULL = [0, 0, 0, 1, 1, 1];

/** A whole cube: nothing gets, sees or shoots past it. */
function whole(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  const shapes = (block as { shapes?: number[][] } | null)?.shapes;
  return (
    block?.boundingBox === "block" &&
    shapes?.length === 1 &&
    FULL.every((edge, i) => shapes[0]![i] === edge)
  );
}

/** The small shelter has four cells inside, a hole two. In more room than this a mob could be in there as well. */
const MAX_ROOM = 6;
const NEIGHBOURS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;

/** No mob on easy or normal opens or breaks a door that is shut, and none sees through it. */
function shutDoor(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  if (!block?.name?.endsWith("_door")) return false;
  return String(block.getProperties?.().open) === "false";
}

/** The body is in a space, a hole or a small room, with whole blocks or a shut door on every side. */
export function closedIn(bot: Bot): boolean {
  const position = bot.entity?.position;
  if (!position || typeof bot.blockAt !== "function") return false;
  const feet = new Vec3(
    Math.floor(position.x),
    Math.floor(position.y + 0.01),
    Math.floor(position.z),
  );
  const room = [feet];
  const seen = new Set([feet.toString()]);
  for (const cell of room) {
    for (const [x, y, z] of NEIGHBOURS) {
      const next = cell.offset(x, y, z);
      if (seen.has(next.toString())) continue;
      seen.add(next.toString());
      if (whole(bot, next) || shutDoor(bot, next)) continue;
      if (room.length >= MAX_ROOM) return false;
      room.push(next);
    }
  }
  return true;
}

/** A hole of the body's own width with nothing overhead: there is no running out of it. */
export function inOpenHole(bot: Bot): boolean {
  const position = bot.entity?.position;
  if (!position || typeof bot.blockAt !== "function") return false;
  const feet = new Vec3(
    Math.floor(position.x),
    Math.floor(position.y + 0.01),
    Math.floor(position.z),
  );
  if (!whole(bot, feet.offset(0, -1, 0))) return false;
  const sides = [0, 1].every((up) =>
    [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ].every(([x, z]) => whole(bot, feet.offset(x!, up, z!))),
  );
  return sides && bot.blockAt(feet.offset(0, 2, 0))?.boundingBox === "empty";
}
