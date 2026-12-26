import type { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import type { Vec3 } from "@civ/shared";
import { steerToSafety } from "./air-steering.js";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { isVerifiedStanding } from "./interaction.js";
import { isSafeStep } from "./land-movements.js";

type Cell = { x: number; y: number; z: number };

function cellOf(pos: Vec3): Cell {
  return { x: Math.floor(pos.x), y: Math.floor(pos.y + 0.01), z: Math.floor(pos.z) };
}

function columnKey(cell: Cell): string {
  return `${cell.x},${cell.z}`;
}

/** Cells on the straight line the pathfinder steers along, without the one the body is in. */
function cellsTowards(from: Vec3, to: Vec3): Cell[] {
  const steps = Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / 0.2);
  const here = columnKey(cellOf(from));
  const cells = new Map<string, Cell>();
  for (let step = 1; step <= steps; step += 1) {
    const cell = cellOf({
      x: from.x + ((to.x - from.x) * step) / steps,
      y: from.y,
      z: from.z + ((to.z - from.z) * step) / steps,
    });
    if (columnKey(cell) !== here) cells.set(columnKey(cell), cell);
  }
  return [...cells.values()];
}

/** What body and guard need of a place: is the cell the middle of the body is in one it must not stand in? */
function isOverDanger(bot: Bot, pos: Vec3): boolean {
  return cellIsUnsafeToEnter(bot, cellOf(pos));
}

/**
 * The pathfinder stops the body by putting it in the middle of its cell. On the last bit of a block beside a hole that is
 * right over the hole. Runs `stop`, and leaves the body where it stood if that is where it would end up.
 */
export function stopWithoutFalling(bot: Bot, stop: () => void): void {
  const body = bot.entity?.position;
  const before = body && { x: body.x, z: body.z };
  stop();
  putBack(bot, before);
}

function putBack(bot: Bot, before: { x: number; z: number } | undefined): void {
  const body = bot.entity?.position;
  if (!body || !before || (body.x === before.x && body.z === before.z)) return;
  if (!isOverDanger(bot, body)) return;
  body.x = before.x;
  body.z = before.z;
}

/** The cell to step back to from the edge of a hole: the last safe one, or one the body still stands on. */
export function cellToStepBackTo(bot: Bot, lastSafe: Vec3 | undefined): Vec3 | undefined {
  const body = bot.entity;
  if (!body?.position || !body.onGround || !isOverDanger(bot, body.position)) return undefined;
  const { x, y, z } = body.position;
  const under = [-0.3, 0.3].flatMap((dx) =>
    [-0.3, 0.3].map((dz) => cellOf({ x: x + dx, y, z: z + dz })),
  );
  const cells = lastSafe ? [cellOf(lastSafe), ...under] : under;
  return cells.find(
    (cell) =>
      Math.hypot(cell.x + 0.5 - x, cell.z + 0.5 - z) < 1.5 &&
      isVerifiedStanding(bot, cell, { fromY: y, maxDrop: 0 }) &&
      !cellIsUnsafeToEnter(bot, cell),
  );
}

/**
 * Checks the route a trip really walks (#115), in place of the ground straight ahead of the body.
 *
 * Every new route is checked before its first step. The pathfinder then steers in a straight line to the
 * next cell from wherever the body is, so a body that was knocked off its route could be led over a drop
 * the route goes round: then a new route is planned from where it stands.
 */
export function followRoute(
  bot: Bot,
  replan: () => void,
): {
  accept: (path: readonly Vec3[]) => boolean;
  lastSafe: () => Vec3 | undefined;
  stop: () => void;
} {
  let ahead: readonly Vec3[] = [];
  let known = new Set<string>();
  let lastSafe: Vec3 | undefined;
  let tickStart: { x: number; z: number } | undefined;
  // Heard before the pathfinder, which may move the body when it stops by itself.
  const beforeTick = () => {
    const body = bot.entity;
    tickStart = body?.position && { x: body.position.x, z: body.position.z };
    if (body?.position && body.onGround && !isOverDanger(bot, body.position)) {
      lastSafe = { x: body.position.x, y: body.position.y, z: body.position.z };
    }
  };
  const onTick = () => {
    putBack(bot, tickStart);
    const body = bot.entity;
    const next = ahead[0];
    // After the pathfinder has set the controls for this tick.
    if (steerToSafety(bot, lastSafe)) return;
    if (!body?.position || !next || !body.onGround) return;
    if (known.has(columnKey(cellOf(body.position)))) return;
    const leadsOverDrop = cellsTowards(body.position, next).some(
      (cell) => !known.has(columnKey(cell)) && cellIsUnsafeToEnter(bot, cell),
    );
    if (!leadsOverDrop) return;
    ahead = [];
    replan();
  };
  (bot as unknown as EventEmitter).prependListener("physicsTick", beforeTick);
  bot.on("physicsTick", onTick);
  return {
    accept(path) {
      const start = bot.entity?.position;
      if (!start) return false;
      // Standing on the edge of a hole, the way on leads over it. The body steps back first.
      if (bot.entity.onGround && cellToStepBackTo(bot, lastSafe)) return false;
      const cells = [cellOf(start), ...path.map(cellOf)];
      // The pathfinder takes the cells it has walked off the front of this same list.
      ahead = path;
      known = new Set(cells.map(columnKey));
      return cells.every((cell, i) => i < 2 || isSafeStep(bot, cells[i - 1]!, cell));
    },
    lastSafe: () => lastSafe,
    stop: () => {
      bot.removeListener("physicsTick", beforeTick);
      bot.removeListener("physicsTick", onTick);
    },
  };
}
