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
/**
 * They have a shape to stand on or bump into, and lava flows in all the same and destroys them: not "solid" to the game
 * (`BlockStateBase#isSolid`, as listed for each block in the MCPropertyEncyclopedia).
 */
const GIVES_WAY =
  /_carpet$|^(flower_pot|potted_.+|repeater|comparator|lily_pad|cocoa|pitcher_crop|(flowering_)?azalea|end_rod|chorus_plant|chorus_flower)$|_skull$|^(?!piston).+_head$/;

/** A cell that changed, and how many ticks ago. Every change of a cell is one of these. */
export type LavaChange = {
  cell: Vec3;
  ago: number;
  /** For how many ticks there is known to be lava in it, if it came that lately. */
  lavaFor?: number;
};

export const keyOf = ({ x, y, z }: Vec3) => `${x},${y},${z}`;
const paceOf = (bot: Bot) => (/nether/.test(bot.game?.dimension ?? "") ? FAST : SLOW);

/** After this many ticks without a change, lava lies still. */
export const settledAfter = (bot: Bot): number => paceOf(bot).delay * SLOWEST + 10;

/**
 * The ticks until lava gets to each cell it will reach. `changed`: what changed lately.
 * Lava that lies still beside none of them goes nowhere, so it is not asked about.
 */
export function lavaArrivals(bot: Bot, changed: Iterable<LavaChange>): Map<string, number> {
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
    return here.boundingBox !== "block" || GIVES_WAY.test(here.name);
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

  const changes = [...changed];
  const lavaFor = new Map(changes.map((change) => [keyOf(change.cell), change.lavaFor]));
  /** The first change that lava was there to answer: what happened before it came did not start it. */
  const started = new Map<string, { cell: Vec3; ago: number }>();
  for (const { cell, ago } of changes) {
    for (const near of [cell, below(cell), { ...cell, y: cell.y + 1 }, ...beside(cell)]) {
      const key = keyOf(near);
      if (ago > (lavaFor.get(key) ?? Infinity) || ago <= (started.get(key)?.ago ?? -1)) continue;
      if (lavaAt(near)) started.set(key, { cell: near, ago });
    }
  }
  for (const { cell, ago } of started.values()) later(cell, Math.max(1, delay - ago));
  for (let steps = 0; due.length > 0 && steps < MAX_STEPS; steps += 1) {
    const { cell, at } = due.shift()!;
    const lava = lavaAt(cell)!;
    const under = below(cell);
    const goesDown = lets(under) && !lavaAt(under);
    if (goesDown) {
      flowInto(under, { amount: 8, falling: true, source: false }, at);
      // It is asked again once there is lava below it.
      if (lava.source) later(cell, at + delay);
    } else {
      // Lava that comes in above fills up the lava below, which then runs on further.
      const lower = lavaAt(under);
      if (lower && !lower.source && !lower.falling)
        flowInto(under, { amount: 8, falling: true, source: false }, at);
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
      if (steps[i] !== least) return;
      // What a cell gets comes from the fullest cell beside it, not from the one that flows into it.
      const full = Math.max(...beside(side).map((next) => lavaAt(next)?.amount ?? 0)) - drop;
      if ((lavaAt(side)?.amount ?? 0) < full)
        flowInto(side, { amount: full, falling: false, source: false }, at);
    });
  }
  return arrivals;
}
