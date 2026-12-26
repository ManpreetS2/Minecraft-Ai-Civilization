/** Where lava that has just moved, or been let loose, goes next, by the rules of 1.21.11 (`FlowingFluid`, `LavaFluid`). */
import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";

type Lava = { amount: number; falling: boolean; source: boolean };
type Sampled = {
  name: string;
  boundingBox?: string;
  metadata?: number;
  isWaterlogged?: boolean;
} | null;

/** Lava runs far only in the Nether. */
const SLOW = { drop: 2, delay: 30, holesWithin: 2 };
const FAST = { drop: 1, delay: 10, holesWithin: 4 };
/** Lava that rises can wait four times as long before it goes on. */
const SLOWEST = 4;
const MAX_STEPS = 1_000;
export const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
/** Not solid, and yet no lava gets in. */
const KEEPS_OUT = /_door$|_sign$|^(ladder|sugar_cane|bubble_column|structure_void)$|_portal$/;

export const keyOf = ({ x, y, z }: Vec3) => `${x},${y},${z}`;
const paceOf = (bot: Bot) => (/nether/.test(bot.game?.dimension ?? "") ? FAST : SLOW);

/** After this many ticks without a change, lava lies still. */
export const settledAfter = (bot: Bot): number => paceOf(bot).delay * SLOWEST + 10;

/**
 * The ticks until lava gets to each cell it will reach. `changed`: the cells that changed lately, and how many ticks ago.
 * Lava that lies still beside none of them goes nowhere, so it is not asked about.
 */
export function lavaArrivals(
  bot: Bot,
  changed: Iterable<{ cell: Vec3; ago: number }>,
): Map<string, number> {
  const { drop, delay, holesWithin } = paceOf(bot);
  const sampled = new Map<string, Sampled>();
  const block = (at: Vec3): Sampled => {
    const key = keyOf(at);
    let found = sampled.get(key);
    if (found === undefined) {
      found = bot.blockAt(new Vec3Class(at.x, at.y, at.z)) as Sampled;
      sampled.set(key, found);
    }
    return found;
  };
  const flowed = new Map<string, Lava>();
  /** Where it met water. */
  const stone = new Set<string>();
  const lavaAt = (at: Vec3): Lava | undefined => {
    const fresh = flowed.get(keyOf(at));
    if (fresh) return fresh;
    const here = block(at);
    if (here?.name !== "lava") return undefined;
    const level = here.metadata ?? 0;
    return {
      amount: level >= 8 || level === 0 ? 8 : 8 - level,
      falling: level >= 8,
      source: level === 0,
    };
  };
  const lets = (at: Vec3): boolean => {
    const here = block(at);
    if (!here || stone.has(keyOf(at))) return false;
    if (here.name === "lava") return true;
    if (here.name === "water" || here.isWaterlogged || KEEPS_OUT.test(here.name)) return false;
    return here.boundingBox !== "block";
  };
  const below = ({ x, y, z }: Vec3) => ({ x, y: y - 1, z });
  const beside = ({ x, y, z }: Vec3) => SIDES.map(([dx, dz]) => ({ x: x + dx, y, z: z + dz }));
  const isHole = (at: Vec3) => lets(below(at));
  const stepsToHole = (at: Vec3, steps: number, from: Vec3): number => {
    let least = Infinity;
    for (const next of beside(at)) {
      if ((next.x === from.x && next.z === from.z) || !lets(next) || lavaAt(next)?.source) continue;
      if (isHole(next)) return steps;
      if (steps < holesWithin) least = Math.min(least, stepsToHole(next, steps + 1, at));
    }
    return least;
  };
  /** Lava that touches water turns to stone. */
  const turnsToStone = (at: Vec3) =>
    [...beside(at), { ...at, y: at.y + 1 }].some((next) => block(next)?.name === "water");

  const arrivals = new Map<string, number>();
  const due: Array<{ cell: Vec3; at: number }> = [];
  const later = (cell: Vec3, at: number) => {
    const place = due.findIndex((other) => other.at > at);
    due.splice(place < 0 ? due.length : place, 0, { cell, at });
  };
  const flowInto = (cell: Vec3, lava: Lava, at: number) => {
    const key = keyOf(cell);
    if (turnsToStone(cell)) return void stone.add(key);
    flowed.set(key, lava);
    if (!arrivals.has(key)) arrivals.set(key, at);
    later(cell, at + delay);
  };

  const started = new Set<string>();
  for (const { cell, ago } of changed) {
    for (const near of [cell, below(cell), { ...cell, y: cell.y + 1 }, ...beside(cell)]) {
      if (started.has(keyOf(near)) || !lavaAt(near)) continue;
      started.add(keyOf(near));
      later(near, Math.max(1, delay - ago));
    }
  }
  for (let steps = 0; due.length > 0 && steps < MAX_STEPS; steps += 1) {
    const { cell, at } = due.shift()!;
    const lava = lavaAt(cell)!;
    const under = below(cell);
    const goesDown = lets(under) && !lavaAt(under);
    if (goesDown) {
      flowInto(under, { amount: 8, falling: true, source: false }, at);
      // It is asked again once there is lava below it.
      if (lava.source) later(cell, at + delay);
    }
    const sides = beside(cell);
    const spreads = goesDown
      ? sides.filter((side) => lavaAt(side)?.source).length >= 3
      : lava.source || !lets(under);
    if (!spreads) continue;
    const amount = lava.amount - drop;
    if (amount <= 0) continue;
    const open = sides.filter((side) => lets(side) && !lavaAt(side)?.source);
    const steps = open.map((side) => (isHole(side) ? 0 : stepsToHole(side, 1, cell)));
    const least = Math.min(...steps);
    open.forEach((side, i) => {
      if (steps[i] === least && (lavaAt(side)?.amount ?? 0) < amount)
        flowInto(side, { amount, falling: false, source: false }, at);
    });
  }
  return arrivals;
}
