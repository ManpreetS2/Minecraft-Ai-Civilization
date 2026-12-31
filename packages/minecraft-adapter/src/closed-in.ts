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

/** The body stands in a space of its own size with whole blocks on every side: no mob gets at it, and none sees it. */
export function closedIn(bot: Bot): boolean {
  return walls(bot) === "closed";
}

/** The same with nothing overhead: there is no running out of it. */
export function inOpenHole(bot: Bot): boolean {
  return walls(bot) === "open above";
}

function walls(bot: Bot): "closed" | "open above" | undefined {
  const position = bot.entity?.position;
  if (!position || typeof bot.blockAt !== "function") return undefined;
  const feet = new Vec3(
    Math.floor(position.x),
    Math.floor(position.y + 0.01),
    Math.floor(position.z),
  );
  if (!whole(bot, feet.offset(0, -1, 0))) return undefined;
  const sides = [0, 1].every((up) =>
    [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ].every(([x, z]) => whole(bot, feet.offset(x!, up, z!))),
  );
  if (!sides) return undefined;
  const over = feet.offset(0, 2, 0);
  if (whole(bot, over)) return "closed";
  return bot.blockAt(over)?.boundingBox === "empty" ? "open above" : undefined;
}
