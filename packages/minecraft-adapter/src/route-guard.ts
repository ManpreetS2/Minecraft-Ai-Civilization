import type { Bot } from "mineflayer";
import type { Vec3 } from "@civ/shared";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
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
): { accept: (path: readonly Vec3[]) => boolean; stop: () => void } {
  let ahead: readonly Vec3[] = [];
  let known = new Set<string>();
  const onTick = () => {
    const body = bot.entity;
    const next = ahead[0];
    if (!body?.position || !next || !body.onGround) return;
    if (known.has(columnKey(cellOf(body.position)))) return;
    const leadsOverDrop = cellsTowards(body.position, next).some(
      (cell) => !known.has(columnKey(cell)) && cellIsUnsafeToEnter(bot, cell),
    );
    if (!leadsOverDrop) return;
    ahead = [];
    replan();
  };
  bot.on("physicsTick", onTick);
  return {
    accept(path) {
      const start = bot.entity?.position;
      if (!start) return false;
      const cells = [cellOf(start), ...path.map(cellOf)];
      // The pathfinder takes the cells it has walked off the front of this same list.
      ahead = path;
      known = new Set(cells.map(columnKey));
      return cells.every((cell, i) => i < 2 || isSafeStep(bot, cells[i - 1]!, cell));
    },
    stop: () => {
      bot.removeListener("physicsTick", onTick);
    },
  };
}
