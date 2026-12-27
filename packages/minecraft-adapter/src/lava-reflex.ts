/**
 * A body that lava is about to reach where it stands walks to the nearest safe ground, whatever else it was doing, and
 * so does one that lava or fire has reached. Like coming up for air it is a reflex, not a decision, and it is only about
 * that: lava that lies still, mobs, and all other risks are the citizen's own business.
 *
 * It walks only where the land routes lead, with all their checks, and never into water or down more than a step.
 */
import type { Bot, ControlState } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import { ok, type Vec3 } from "@civ/shared";
import { shuttingDoors } from "./doors.js";
import { cellIsUnsafeToEnter, classifyHazardName } from "./hazard-nav.js";
import { hasWindowOpen } from "./hit-reflex.js";
import { keyOf, lavaArrivals, settledAfter, SIDES } from "./lava-flow.js";
import { configureMovements } from "./pathing.js";
import { Move, type RouteMove, type RoutePlanner } from "./route-move.js";
import { isSurfacing } from "./surface-reflex.js";

/** Lava that gets here within three seconds is an immediate danger. */
const ALARM_TICKS = 60;
/** A body that stays in one cell for this long is not just passing. */
const STAYS_TICKS = 10;
const CHECK_TICKS = 5;
/** How long an open window may take to close by itself. Its items are put back meanwhile. */
const WINDOW_TICKS = 25;
/** Spare ticks between the body leaving a cell and the lava getting there. */
const MARGIN_TICKS = 10;
const MAX_WALK_TICKS = 300;
/** No cell gained for this long: look for the way again. */
const STUCK_TICKS = 30;
/** Further than this from the straight line to the next cell, the body was pushed off its way. */
const OFF_WAY = 0.7;
/** Longest wait for the reflex to be done, also when no ticks come any more: longer than a walk may take. */
const CLEAR_WAIT_MS = 20_000;
/** Slower than this, in blocks per tick, the body as good as rests. */
const SLOW = 0.03;
/**
 * This near to the middle of the last cell it has arrived: the whole body is inside. One tick of walking carries it
 * 0.22 on, slide included, so to aim closer than half of that is to step to and fro over the middle without end.
 */
const ARRIVED = 0.18;
const NEAR = { side: 12, down: 4, up: 16 };
const SEARCH_CELLS = 600;
/** How many cells to look at for a way through lava: as far as anybody could live. */
const WADE_CELLS = 40;
const HALF_WIDTH = 0.3;
const HEIGHT = 1.8;
/** What the body gets up on without a jump. */
const STEP = 0.6;
/** Falling this far does not hurt. Every block more costs one point of health. */
const HARMLESS_FALL = 3;
const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const;

export type LavaEscape = {
  danger: "lava" | "fire";
  /** It had reached the body before the body could leave. */
  touched: boolean;
  from: Vec3;
  to: Vec3;
  result: "safe" | "no safe way" | "not finished" | "died";
  healthBefore: number;
  healthAfter: number;
  durationMs: number;
};
type Danger = { kind: "lava" | "fire"; touching: boolean; arrivals: Map<string, number> };
/** `gap`: nothing is underfoot there, and this is the point to fall through. */
type Step = { cell: Vec3; door?: Vec3; gap?: { x: number; z: number } };
type Walk = {
  danger: Danger;
  since: number;
  started: number;
  from: Vec3;
  health: number;
  touched: boolean;
  way?: Step[];
  idle: number;
  /** Where the body was when it set out for the next cell. */
  leg?: { x: number; z: number };
  /** Lava has changed since the way was chosen. */
  lookAgain: boolean;
  opening: boolean;
  finished: () => void;
};
type Reflex = {
  walk?: Walk;
  last?: LavaEscape;
  listeners: Set<() => void>;
  waiters: Set<() => void>;
};
const reflexes = new WeakMap<Bot, Reflex>();

const floored = ({ x, y, z }: Vec3): Vec3 => ({
  x: Math.floor(x),
  y: Math.floor(y + 0.01),
  z: Math.floor(z),
});
const spot = (at: Vec3) => `${at.x} ${at.y} ${at.z}`;

/** What happened, for the record and for the citizen itself. */
export function describeLavaEscape(escape: LavaEscape): string {
  const { danger, touched, from, to, result } = escape;
  const what = danger === "lava" ? "Lava" : "Fire";
  const came = `${what} ${touched ? "reached" : "was about to reach"} ${spot(from)}`;
  if (result === "no safe way") return `${came}; there was no safe way out`;
  if (result === "died") return `${came}; the body died on its way out`;
  if (spot(from) === spot(to)) {
    if (result !== "safe") return `${came}; the body could not leave`;
    return `${came}; ${touched ? "the body is clear of it" : "it went another way"}`;
  }
  return `${came}; the body walked to ${spot(to)}${result === "safe" ? "" : ", not safe yet"}`;
}

/** Every cell that a body at `at` is in. */
function cellsOf({ x, y, z }: Vec3): Vec3[] {
  const span = (from: number, to: number) => {
    const all: number[] = [];
    for (let i = Math.floor(from); i <= Math.floor(to); i += 1) all.push(i);
    return all;
  };
  const wide = (v: number) => span(v - HALF_WIDTH + 1e-3, v + HALF_WIDTH - 1e-3);
  return span(y + 0.01, y + HEIGHT - 0.01).flatMap((cy) =>
    wide(x).flatMap((cx) => wide(z).map((cz) => ({ x: cx, y: cy, z: cz }))),
  );
}

const nameAt = (bot: Bot, { x, y, z }: Vec3) => bot.blockAt(new Vec3Class(x, y, z))?.name;

/** Lava or fire that the body is in. Standing on magma or on a campfire is not something that came to it. */
function touching(bot: Bot, at: Vec3): "lava" | "fire" | undefined {
  const names = cellsOf(at).map((cell) => nameAt(bot, cell));
  if (names.some((name) => classifyHazardName(name) === "lava")) return "lava";
  return names.some((name) => name === "fire" || name === "soul_fire") ? "fire" : undefined;
}

const soonest = (arrivals: Map<string, number>, cells: Vec3[]) =>
  Math.min(...cells.map((cell) => arrivals.get(keyOf(cell)) ?? Infinity));

/**
 * Can the body move straight from `at` to `to`, on the level or up what it can step on? A fence post, a pane or a chest in the
 * cell can be in the way, and so can a mob or a boat.
 * With `own` only what stands in that cell counts: along the edge of another one the body slides.
 */
function canShift(bot: Bot, at: Vec3, to: Vec3, own?: Vec3): boolean {
  const boxes = Object.values(bot.entities ?? {})
    .filter((other) => other?.position && other.id !== bot.entity.id && (other.width ?? 0) > 0.3)
    .map(({ position: p, width, height }) => {
      const half = width! / 2;
      return [p.x - half, p.y, p.z - half, p.x + half, p.y + (height ?? 1), p.z + half];
    });
  const parts = Math.ceil(Math.hypot(to.x - at.x, to.z - at.z) / 0.1);
  return Array.from({ length: parts + 1 }, (_, i) => i / Math.max(1, parts)).every((part) => {
    const [x, z] = [at.x + (to.x - at.x) * part, at.z + (to.z - at.z) * part];
    const hits = ([x1, y1, z1, x2, y2, z2]: number[]) =>
      Math.min(x2! - x, x - x1!, z2! - z, z - z1!) > 1e-3 - HALF_WIDTH &&
      y2! > at.y + STEP &&
      y1! < at.y + HEIGHT;
    const cells = cellsOf({ x, y: at.y, z });
    // A fence is higher than its cell.
    const lower = cells.map((cell) => ({ ...cell, y: cell.y - 1 }));
    const all = [...cells, ...lower].filter(({ x, z }) => !own || (x === own.x && z === own.z));
    const blocked = all.some((cell) =>
      (bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))?.shapes ?? []).some((shape) => {
        const [x1, y1, z1, x2, y2, z2] = shape as number[];
        const { x: cx, y: cy, z: cz } = cell;
        return hits([cx + x1!, cy + y1!, cz + z1!, cx + x2!, cy + y2!, cz + z2!]);
      }),
    );
    // Whoever stands against the body already does not keep it from moving away.
    return !blocked && (part === 0 || own || !boxes.some(hits));
  });
}

/**
 * Is there something under a body whose middle is over this point, in the layer of blocks `y`? The pathfinder takes an
 * open trapdoor or a ladder for a floor, but its shape is only at the edge of the cell, beside the body.
 */
function carries(bot: Bot, { x, y, z }: Vec3): boolean {
  return cellsOf({ x, y, z })
    .filter((cell) => cell.y === y)
    .some((cell) =>
      (bot.blockAt(new Vec3Class(cell.x, y, cell.z))?.shapes ?? []).some((shape) => {
        const [x1, , z1, x2, , z2] = shape as number[];
        const [dx, dz] = [x - cell.x, z - cell.z];
        return Math.min(x2! - dx, dx - x1!, z2! - dz, dz - z1!) > 1e-3 - HALF_WIDTH;
      }),
    );
}
/** The point in the layer below the cell, under a body in the middle of it. */
const under = ({ x, y, z }: Vec3): Vec3 => ({ x: x + 0.5, y: y - 1, z: z + 0.5 });

/** Where in such a cell a body falls past what is at its edge. */
function gapIn(bot: Bot, cell: Vec3): { x: number; z: number } {
  const [x1, , z1, x2, , z2] = (bot.blockAt(new Vec3Class(cell.x, cell.y - 1, cell.z))
    ?.shapes?.[0] ?? []) as number[];
  // Between a thin plate at one side of the cell and the other side.
  const between = (from = 0, to = 1) => (to < 0.5 ? (to + 1) / 2 : from > 0.5 ? from / 2 : 0.5);
  return { x: cell.x + between(x1, x2), z: cell.z + between(z1, z2) };
}

/**
 * Can a walking body cross this one shaft without falling? Only straight over a plate that lies across its way: that
 * leaves a gap of 0.2 blocks, one tick of walking. Along the plate it is a whole cell.
 */
function isNarrow(bot: Bot, from: Vec3, to: Vec3): boolean {
  if (from.y !== to.y || (from.x !== to.x && from.z !== to.z)) return false;
  const shapes = (bot.blockAt(new Vec3Class(to.x, to.y - 1, to.z))?.shapes ?? []) as number[][];
  return shapes.some(([x1, , z1, x2, y2, z2]) => {
    const [thick, wide] = from.x !== to.x ? [x2! - x1!, z2! - z1!] : [z2! - z1!, x2! - x1!];
    return thick! < 0.5 && wide! === 1 && y2 === 1;
  });
}

/**
 * Has the body something under it all the way to `to`, at its height or a step lower? A step up is jumped, and in the
 * air it is not asked.
 */
function staysUp(bot: Bot, at: Vec3, to: Vec3): boolean {
  const end = under(to);
  const layer = Math.floor(at.y - 0.01);
  if (to.y - 1 > layer || !bot.entity.onGround) return true;
  const parts = Math.max(1, Math.ceil(Math.hypot(end.x - at.x, end.z - at.z) / 0.1));
  return Array.from({ length: parts + 1 }, (_, i) => i / parts).every((part) => {
    const [x, z] = [at.x + (end.x - at.x) * part, at.z + (end.z - at.z) * part];
    return [layer, layer - 1].some((y) => carries(bot, { x, y, z }));
  });
}

/**
 * A step up round a corner can be too tight to jump from here: the body would hit the wall beside the step, and have to
 * jump again. Then this is the point in front of the step to walk to first.
 */
function besideStep(bot: Bot, at: Vec3, cell: Vec3): { x: number; z: number } | undefined {
  const middle = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
  if (canShift(bot, { ...at, y: cell.y }, middle)) return undefined;
  return [
    { x: at.x, z: middle.z },
    { x: middle.x, z: at.z },
  ].find(
    ({ x, z }) =>
      canShift(bot, at, { x, y: at.y, z }) &&
      canShift(bot, { x, y: cell.y, z }, middle) &&
      staysUp(bot, at, { x: x - 0.5, y: Math.floor(at.y + 0.01), z: z - 0.5 }),
  );
}

/** Where a body comes down that has nothing under it in this cell, if it falls at most this far. A ladder slows it down. */
function landing(bot: Bot, cell: Vec3, most: number): Vec3 | undefined {
  let fall = 0;
  for (let { y } = cell; fall <= most; y -= 1) {
    const at = { ...cell, y };
    const name = nameAt(bot, { ...at, y: y - 1 });
    if (name === undefined || classifyHazardName(name)) return undefined;
    if (carries(bot, under(at))) return cellIsUnsafeToEnter(bot, at) ? undefined : at;
    fall = name === "ladder" || name === "vine" ? 0 : fall + 1;
  }
  return undefined;
}

/** How far `at` is from the straight line between two points. */
function offLine(at: Vec3, from: { x: number; z: number }, to: { x: number; z: number }): number {
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  const along = ((at.x - from.x) * dx + (at.z - from.z) * dz) / (dx * dx + dz * dz || 1);
  const t = Math.min(1, Math.max(0, along));
  return Math.hypot(at.x - from.x - t * dx, at.z - from.z - t * dz);
}

/** How much of its speed the body keeps in a tick on this ground, and how much a tick of walking gives it, as in the game. */
function grip(ground: string | undefined): { keeps: number; gains: number } {
  const slips =
    ground === "blue_ice"
      ? 0.989
      : ground?.endsWith("ice")
        ? 0.98
        : ground === "slime_block"
          ? 0.8
          : 0.6;
  const keeps = slips * 0.91;
  return { keeps, gains: 0.098 * (0.546 / keeps) ** 3 };
}

/** How far it still goes from this speed when it walks against it. */
function brakesIn(speed: number, { keeps, gains }: ReturnType<typeof grip>): number {
  let far = 0;
  for (let left = speed - gains; left > 0; left = left * keeps - gains) far += left;
  return far;
}

/** Ticks that a step takes. */
const ticksFor = (from: Vec3, to: Vec3, door: boolean) =>
  (from.x !== to.x && from.z !== to.z ? 8 : 6) + (to.y > from.y ? 6 : 0) + (door ? 15 : 0);

/** For a body in lava with lava on every side: the shortest way through it. To stand there is worse. */
function wayThroughLava(bot: Bot): Step[] | undefined {
  const start = floored(bot.entity.position);
  const open: Vec3[][] = [[start]];
  const seen = new Set([keyOf(start)]);
  const at = (cell: Vec3) => bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
  while (open.length > 0 && seen.size < WADE_CELLS) {
    const floors: Vec3[][] = [];
    const gaps: Vec3[][] = [];
    const way = open.shift()!;
    const last = way[way.length - 1]!;
    if (at(last)?.name !== "lava" && way.length > 1) return way.slice(1).map((cell) => ({ cell }));
    for (const [dx, dz] of SIDES) {
      const to = { x: last.x + dx, y: last.y, z: last.z + dz };
      const body = [at(to), at({ ...to, y: to.y + 1 })];
      const clear = body.every(
        (block) =>
          (block?.boundingBox === "empty" || block?.name.endsWith("_carpet")) &&
          [undefined, "lava"].includes(classifyHazardName(block.name)),
      );
      if (seen.has(keyOf(to)) || !clear || at({ ...to, y: to.y - 1 })?.boundingBox !== "block")
        continue;
      seen.add(keyOf(to));
      (carries(bot, under(to)) ? floors : gaps).push([...way, to]);
    }
    // Over an open trapdoor or a ladder only if there is no floor as near: another cell of lava is worse.
    open.push(...floors, ...gaps);
  }
  return undefined;
}

/**
 * The way to the nearest cell that the lava does not get to, passing each cell well before it. If there is none, to the
 * one that it gets to last, if that is later than here. For a body that only leans over into the danger, the nearest
 * can be the middle of its own cell.
 */
function findWay(bot: Bot, { kind, touching: touches, arrivals }: Danger): Step[] | undefined {
  const planner = configureMovements(bot).movements as unknown as RoutePlanner;
  const { x, y, z } = bot.entity.position;
  const cell = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  const own = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
  // On a carpet the body counts as in its cell, as for the pathfinder.
  const stands = y - cell.y > 0.1 && bot.entity.onGround && own?.boundingBox === "block";
  const start = new Move(cell.x, cell.y + (stands ? 1 : 0), cell.z, 0, 0);
  /** `spare`: the fewest ticks between the body leaving a cell, or a corner, and the lava getting there. */
  type Node = { move: RouteMove; at: number; spare: number; step: Step; from?: Node };
  const reach = ({ x: cx, y: cy, z: cz }: Vec3) => {
    const cells = [cy, cy + 1].map((level) => ({ x: cx, y: level, z: cz }));
    // Lava also gets into what it stands on, if that is something like a repeater.
    const floor = { x: cx, y: cy - 1, z: cz };
    if (bot.blockAt(new Vec3Class(cx, cy - 1, cz))?.boundingBox === "block") cells.push(floor);
    return soonest(arrivals, cells);
  };
  /** The body sweeps through both corners of a diagonal step, and its head through what is above a step down. */
  const corners = (from: Vec3, to: Vec3) => [
    ...(to.y < from.y ? [{ ...to, y: from.y }] : []),
    ...(from.x === to.x || from.z === to.z
      ? []
      : [from.y, to.y].flatMap((level) => [
          { x: from.x, y: level, z: to.z },
          { x: to.x, y: level, z: from.z },
        ])),
  ];
  const inside = (at: Vec3) => ({ x: at.x + 0.5, y, z: at.z + 0.5 });
  const middle = inside(cell);
  /** Not further than `most`, and to where the lava does not get. */
  const fallsSafely = (from: Vec3, most: number) => {
    const down = most > 0 ? landing(bot, from, most) : undefined;
    return down !== undefined && reach(down) === Infinity;
  };
  const canStayHere = () =>
    reach(start) === Infinity &&
    planner.getBlock(start, 0, -1, 0).physical &&
    carries(bot, under(start)) &&
    !touching(bot, middle) &&
    !cellIsUnsafeToEnter(bot, start) &&
    canShift(bot, bot.entity.position, middle);
  const burnsNear = (move: Vec3) =>
    kind === "fire" &&
    [-1, 0, 1].some((dx) =>
      [-1, 0, 1].some((dz) => {
        const name = nameAt(bot, { x: move.x + dx, y: move.y, z: move.z + dz });
        return name === "fire" || name === "soul_fire";
      }),
    );
  const inDoorway = (move: Vec3) => /_door$|_fence_gate$/.test(nameAt(bot, move) ?? "");
  /** On ice or slime a knock carries the body into the next cell, so that one has to be safe too. */
  const slippery = grip(nameAt(bot, { ...start, y: start.y - 1 })).keeps > 0.6;
  const apart = (move: Vec3) =>
    !slippery ||
    [-1, 0, 1].every((dx) =>
      [-1, 0, 1].every((dz) => reach({ x: move.x + dx, y: move.y, z: move.z + dz }) === Infinity),
    );
  const wayTo = (end: Node): Step[] => {
    const way: Step[] = [];
    for (let node: Node | undefined = end; node?.from; node = node.from) way.unshift(node.step);
    return way;
  };
  type Found = { best?: Node; second?: Node; latest?: Node; shaft?: Node };
  /**
   * `pushes`: past what stands beside it in its own cell. `fall`: also down where nothing is underfoot, this far.
   * `narrow`: only over single shafts that it is quick enough for.
   */
  type How = { margin?: number; pushes?: boolean; fall?: number; narrow?: boolean };
  /** `second`: safe, but beside a fire, or in a doorway, which could then not be shut. */
  const search = (
    cutsCorners: boolean,
    { margin = MARGIN_TICKS, pushes = false, fall = 0, narrow = false }: How = {},
  ): Found => {
    const open: Node[] = [{ move: start, at: 0, spare: Infinity, step: { cell } }];
    const seen = new Map<string, number>([[keyOf(start), 0]]);
    let latest: Node | undefined;
    let latestAt = reach(start) + MARGIN_TICKS;
    let second: Node | undefined;
    let shaft: Node | undefined;
    for (let looked = 0; open.length > 0 && looked < SEARCH_CELLS; looked += 1) {
      open.sort((a, b) => a.at - b.at);
      const node = open.shift()!;
      if (node.step.gap) shaft ??= node;
      else if (node.from) {
        const gone = reach(node.move);
        if (gone === Infinity && !burnsNear(node.move) && !inDoorway(node.move) && apart(node.move))
          return { best: node };
        if (gone === Infinity) second ??= node;
        else if (gone > latestAt) [latest, latestAt] = [node, gone];
      }
      for (const move of planner.getNeighbors(node.move)) {
        const { x: mx, y: my, z: mz } = move;
        const aside = Math.max(Math.abs(mx - node.move.x), Math.abs(mz - node.move.z));
        if (aside !== 1 || my < node.move.y - 1 || move.toBreak.length > 0) continue;
        if (move.toPlace.some((place) => !place.useOne)) continue;
        const to = { x: mx, y: my, z: mz };
        const door = move.toPlace[0];
        const at = node.at + ticksFor(node.move, to, Boolean(door));
        if ((seen.get(keyOf(to)) ?? Infinity) <= at) continue;
        const cut = Math.min(...corners(node.move, to).map(reach));
        const reached = cutsCorners ? reach(to) : Math.min(reach(to), cut);
        if (at + margin > reached || cellIsUnsafeToEnter(bot, to)) continue;
        if ([to, { ...to, y: my - 1 }].some((c) => classifyHazardName(nameAt(bot, c)) === "water"))
          continue;
        const falls = !carries(bot, under(to));
        if (falls) {
          if (fall < Infinity && !fallsSafely(to, fall)) continue;
          if (narrow && (!carries(bot, under(node.move)) || !isNarrow(bot, node.move, to)))
            continue;
        } else if (!node.from && (fall === 0 || narrow) && !staysUp(bot, bot.entity.position, to))
          continue;
        // On out of it the same way, or it is not that quick.
        const into = node.step.gap && node.from?.move;
        if (
          narrow &&
          into &&
          (mx - node.move.x !== node.move.x - into.x || mz - node.move.z !== node.move.z - into.z)
        )
          continue;
        const step = {
          cell: to,
          door: door && { x: door.x, y: door.y, z: door.z },
          gap: falls ? gapIn(bot, to) : undefined,
        };
        let spare = Math.min(node.spare, reached - at, cut - at);
        if (node.from) spare = Math.min(spare, reach(node.move) - at);
        // The pathfinder does not see what stands beside the body in its own cell.
        else if (!canShift(bot, bot.entity.position, inside(to), cell)) spare = -Infinity;
        if (spare === -Infinity && !pushes) continue;
        seen.set(keyOf(to), at);
        open.push({ move, at, spare, step, from: node });
      }
    }
    return { second, latest, shaft };
  };
  if (canStayHere() && !burnsNear(start) && !inDoorway(start)) return [{ cell }];
  const clear = search(false);
  const safe = clear.best ?? clear.second;
  if (safe && safe.spare >= MARGIN_TICKS) return wayTo(safe);
  // Lava can brush the body at such a corner. Still better than staying, or than a way round that is even closer.
  const risky = search(true);
  const better = (a?: Node, b?: Node) => (a && b && a.spare < b.spare ? b : (a ?? b));
  const end = better(safe, risky.best ?? risky.second) ?? better(clear.latest, risky.latest);
  if (safe ?? risky.best ?? risky.second) return end && wayTo(end);
  if (canStayHere()) return [{ cell }];
  // Too close for the usual margin, but whoever stays is reached for certain.
  const safeOf = (found: Found) => found.best ?? found.second;
  const pushing = () => search(true, { margin: 0, pushes: true });
  const wayOf = (node?: Node) => node && wayTo(node);
  /** Down the shaft at whose edge it stands already, or one on its way. */
  const down = (fall: number): Step[] | undefined => {
    if (!carries(bot, under(start)) && fallsSafely(start, fall))
      return [{ cell: floored(start), gap: gapIn(bot, start) }];
    const found = search(true, { margin: 0, pushes: true, fall });
    return wayOf(safeOf(found) ?? found.shaft);
  };
  /** Over shafts to a floor behind them, however deep. */
  const across = (margin: number, narrow: boolean) =>
    wayOf(safeOf(search(true, { margin, pushes: true, fall: Infinity, narrow })));
  return (
    wayOf(safeOf(search(true, { margin: 0 })) ?? safeOf(pushing())) ??
    // Over or down an open trapdoor or a ladder only now that no floor is safe, and then rather that than lava.
    down(HARMLESS_FALL) ??
    across(0, true) ??
    // Even where the lava may come at the same moment.
    wayOf(
      safeOf(search(true, { margin: -Infinity })) ??
        safeOf(search(true, { margin: -Infinity, pushes: true })),
    ) ??
    down(HARMLESS_FALL + bot.health - 1) ??
    across(-Infinity, true) ??
    // Most likely it falls to its death, but whoever stays burns for certain.
    across(-Infinity, false) ??
    wayOf(end ?? pushing().latest) ??
    (kind === "lava" && touches ? wayThroughLava(bot) : undefined)
  );
}

/** Watch this body from now on. Call it after `installSurfaceReflex`: air comes first. */
export function installLavaReflex(bot: Bot, told?: (escape: LavaEscape) => void): void {
  if (reflexes.has(bot) || typeof bot.once !== "function") return;
  const reflex: Reflex = { listeners: new Set(), waiters: new Set() };
  reflexes.set(bot, reflex);

  let press: Bot["setControlState"] = () => undefined;
  let look: Bot["look"] = async () => undefined;
  const takeHold = () => {
    press = bot.setControlState.bind(bot);
    look = bot.look.bind(bot);
    bot.setControlState = ((key: ControlState, on: boolean) => {
      if (!reflex.walk) press(key, on);
    }) as Bot["setControlState"];
    bot.look = (async (...args: Parameters<Bot["look"]>) => {
      if (!reflex.walk || reflex.walk.opening) await look(...args);
    }) as Bot["look"];
  };
  // Mineflayer adds these functions only after `createBot` has returned.
  if (typeof bot.setControlState === "function" && typeof bot.look === "function") takeHold();
  else bot.once("inject_allowed", takeHold);

  let now = 0;
  /** Cells near the body that changed, with lava in or beside them, when, and since when they hold lava. */
  const changes = new Map<string, { cell: Vec3; at: number[]; lavaSince?: number }>();
  /** Windows that are closed. The skill that uses one can still keep it as `currentWindow` (window-session.ts). */
  const closed = new WeakSet<object>();
  bot.on("windowClose", (window) => void (window && closed.add(window)));
  let here = "";
  let stays = 0;
  /** Told that there is no way out of this danger. It goes on looking for one. */
  let refused = false;

  bot.on("blockUpdate", (before, after) => {
    const cell = (after ?? before)?.position;
    const at = bot.entity?.position;
    if (!cell || !at) return;
    if (Math.max(Math.abs(cell.x - at.x), Math.abs(cell.z - at.z)) > NEAR.side) return;
    if (cell.y < at.y - NEAR.down || cell.y > at.y + NEAR.up) return;
    const around = [
      [0, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
    ] as const;
    const isLava = ([dx, dy, dz]: readonly [number, number, number]) =>
      nameAt(bot, { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz }) === "lava";
    if (!around.some(isLava)) return;
    const { x, y, z } = cell;
    const known = changes.get(keyOf(cell));
    // Lava that was there lately may have left its next move behind for what comes after it.
    let lavaSince = known?.lavaSince;
    if (!before || before.name === "lava") lavaSince ??= -Infinity;
    else if (after?.name === "lava") lavaSince ??= now;
    changes.set(keyOf(cell), { cell: { x, y, z }, at: [...(known?.at ?? []), now], lavaSince });
    if (reflex.walk) reflex.walk.lookAgain = true;
  });

  const danger = (): Danger | undefined => {
    const at = bot.entity.position;
    const settled = settledAfter(bot);
    for (const [key, change] of changes) {
      change.at = change.at.filter((when) => now - when <= settled);
      if (change.at.length === 0) changes.delete(key);
    }
    const kind = touching(bot, at);
    if (!kind && changes.size === 0) return undefined;
    const arrivals = lavaArrivals(
      bot,
      [...changes.values()].flatMap(({ cell, at: times, lavaSince }) =>
        times.map((when) => ({
          cell,
          ago: now - when,
          lavaFor: lavaSince === undefined ? undefined : now - lavaSince,
        })),
      ),
    );
    if (kind) return { kind, touching: true, arrivals };
    return soonest(arrivals, cellsOf(at)) <= ALARM_TICKS
      ? { kind: "lava", touching: false, arrivals }
      : undefined;
  };

  const release = () => {
    for (const key of CONTROLS) press(key, false);
  };
  const report = (walk: Walk, result: LavaEscape["result"]) => {
    const escape: LavaEscape = {
      danger: walk.danger.kind,
      touched: walk.touched,
      from: walk.from,
      to: floored(bot.entity?.position ?? walk.from),
      result,
      healthBefore: walk.health,
      healthAfter: bot.health,
      durationMs: Date.now() - walk.started,
    };
    reflex.last = escape;
    console.log(
      `[diag lava] ${describeLavaEscape(escape)} (health ${escape.healthBefore} to ${escape.healthAfter})`,
    );
    told?.(escape);
  };
  const end = (result: LavaEscape["result"]) => {
    const { walk } = reflex;
    if (!walk) return;
    release();
    reflex.walk = undefined;
    stays = 0;
    walk.finished();
    report(walk, result);
    for (const done of [...reflex.waiters]) done();
  };
  const begin = (found: Danger) => {
    const walk: Walk = {
      danger: found,
      since: now,
      started: Date.now(),
      from: floored(bot.entity.position),
      health: bot.health,
      touched: found.touching,
      idle: 0,
      lookAgain: false,
      opening: false,
      finished: () => undefined,
    };
    if (!findWay(bot, found)) {
      // Whatever the citizen does may still help more than standing here.
      if (!refused) report(walk, "no safe way");
      refused = true;
      return;
    }
    refused = false;
    reflex.walk = walk;
    release();
    try {
      (bot as unknown as { pathfinder?: { setGoal(goal: null): void } }).pathfinder?.setGoal(null);
    } catch {
      // the walk ends by itself: its keys no longer do anything
    }
    if (bot.usingHeldItem) bot.deactivateItem();
    if (bot.isSleeping) void bot.wake().catch(() => undefined);
    for (const tell of [...reflex.listeners]) tell();
    // The doors that it opens are its own, and shut again behind it.
    void shuttingDoors(bot, async () => {
      await new Promise<void>((resolve) => (walk.finished = resolve));
      return ok({}, 0);
    });
  };

  const openDoor = (walk: Walk, door: Vec3) => {
    const block = bot.blockAt(new Vec3Class(door.x, door.y, door.z));
    if (walk.opening || !block) return;
    walk.opening = true;
    void Promise.resolve(bot.activateBlock(block))
      .catch(() => undefined)
      .finally(() => {
        walk.opening = false;
        walk.lookAgain = true;
      });
  };

  const go = (walk: Walk) => {
    const at = bot.entity.position;
    const burns = touching(bot, at) !== undefined;
    if (burns) walk.touched = true;
    if (now - walk.since > MAX_WALK_TICKS) return end("not finished");
    // A player cannot walk with a window open. Whoever opened it has been told, and puts everything back first.
    // One that is closed already holds nobody, and closing it again would copy its old slots over the inventory.
    const gone = Boolean(bot.currentWindow && closed.has(bot.currentWindow));
    if ((hasWindowOpen(bot) && !gone) || bot.isSleeping) {
      if (!walk.touched && now - walk.since < WINDOW_TICKS) return;
      if (bot.currentWindow && !gone) bot.closeWindow(bot.currentWindow);
    }
    if (walk.opening) return;
    const ahead = walk.way?.[0]?.cell;
    if (ahead && walk.way?.length === 1 && walk.way[0]!.gap && at.y < ahead.y - 0.01) {
      // Down the shaft. At its bottom everything looks different.
      if (!bot.entity.onGround && bot.entity.velocity.y < 0) return release();
      if (bot.entity.onGround && at.y < ahead.y - 0.9) walk.way = undefined;
    }
    // Fallen too far to climb back to its way.
    if (ahead && bot.entity.onGround && at.y < ahead.y - 1.6) walk.way = undefined;
    walk.idle += 1;
    let pushedOff: Step[] | undefined;
    if (ahead && walk.way && walk.leg && bot.entity.onGround) {
      // After a push the straight line to the next cell can lead over anything.
      const middle = { x: ahead.x + 0.5, z: ahead.z + 0.5 };
      if (offLine(at, walk.leg, middle) > OFF_WAY) [walk.way, pushedOff] = [undefined, walk.way];
    }
    if (!walk.way || walk.lookAgain || walk.idle > STUCK_TICKS) {
      const found = danger();
      if (found) walk.danger = found;
      const stuck = walk.idle > STUCK_TICKS;
      walk.lookAgain = false;
      walk.idle = 0;
      const { x: vx, z: vz } = bot.entity.velocity;
      const rests = bot.entity.onGround && Math.hypot(vx, vz) < SLOW;
      // Something keeps it from the middle of the cell. It is out of danger all the same.
      if (!found && stuck && rests && walk.way?.length === 1) return end("safe");
      // The old way only when the danger is still there: after a push it can lead over anything.
      if (found || !walk.way)
        walk.way = findWay(bot, walk.danger) ?? (found ? pushedOff : undefined);
      if (!walk.way) {
        release();
        if (found) return end("not finished");
        // Out of danger, and pushed to where no way begins. While it still slides it may yet slide into something.
        if (rests) end("safe");
        return;
      }
      walk.leg = { x: at.x, z: at.z };
    }
    const { way } = walk;
    const next = way[0]!;
    const { x: vx, z: vz } = bot.entity.velocity;
    const goal = (way.length === 1 && next.gap) || { x: next.cell.x + 0.5, z: next.cell.z + 0.5 };
    const [dx, dz] = [goal.x - at.x, goal.z - at.z];
    const off = Math.hypot(dx, dz);
    const level = Math.abs(at.y - next.cell.y) < 1.01;
    // Where it comes to rest without another step.
    const ground = grip(nameAt(bot, floored(at.offset(0, -0.5, 0))));
    const slide = 1 / (1 - ground.keeps);
    const [restX, restZ] = [dx - vx * slide, dz - vz * slide];
    const rest = Math.hypot(restX, restZ);
    const slow = Math.hypot(vx, vz) < SLOW;
    const arrived = Math.max(off, rest) < ARRIVED && bot.entity.onGround && slow;
    if (way.length === 1 && arrived && !next.gap) {
      const found = danger();
      if (!found?.touching) return end(found ? "not finished" : "safe");
      // The lava was here first: on at once.
      walk.way = undefined;
      return;
    }
    // On a flower pot or a repeater the body stands lower than the cell above it.
    if (way.length > 1 && off < 0.2 && level && at.y >= next.cell.y - 0.9) {
      way.shift();
      walk.idle = 0;
      walk.leg = { x: at.x, z: at.z };
      return go(walk);
    }
    if (next.door) {
      const block = bot.blockAt(new Vec3Class(next.door.x, next.door.y, next.door.z));
      const open = (block?.getProperties() as { open?: boolean } | undefined)?.open;
      if (open === false && off < 1.6) {
        release();
        return openDoor(walk, next.door);
      }
    }
    const climbs = next.cell.y > at.y + 0.6;
    const detour = climbs && bot.entity.onGround ? besideStep(bot, at, next.cell) : undefined;
    // Keep walking while it can still brake, including on ice.
    const speeds = way.length > 1 || off - brakesIn(Math.hypot(vx, vz), ground) > ARRIVED;
    const [toX, toZ] = detour
      ? [detour.x - at.x, detour.z - at.z]
      : speeds
        ? [dx, dz]
        : [restX, restZ];
    void look(Math.atan2(-toX, -toZ), 0, true).catch(() => undefined);
    press("forward", Boolean(detour) || speeds || rest >= (next.gap ? ARRIVED / 3 : ARRIVED));
    const wades = classifyHazardName(nameAt(bot, floored(at))) === "lava";
    press("jump", climbs && (wades || (!detour && off < 1.4 && bot.entity.onGround)));
  };

  bot.on("physicsTick", () => {
    now += 1;
    if (!bot.entity?.position || bot.health <= 0) return;
    if (reflex.walk) {
      if (isSurfacing(bot)) return end("not finished");
      return go(reflex.walk);
    }
    const key = keyOf(floored(bot.entity.position));
    stays = key === here ? stays + 1 : 0;
    here = key;
    // On a ladder the rules for climbing hold the body, and in the water lava turns to stone.
    if (!bot.entity.onGround || isSurfacing(bot)) return;
    const burning = touching(bot, bot.entity.position);
    if (!burning && changes.size === 0) refused = false;
    else if (
      burning
        ? !refused || stays % CHECK_TICKS === 0
        : stays >= STAYS_TICKS && now % CHECK_TICKS === 0
    ) {
      const found = danger();
      if (found) begin(found);
      else refused = false;
    }
  });
  bot.on("death", () => end("died"));
  bot.on("end", () => end("not finished"));
}

/** True while the reflex walks the body away from lava or fire. */
export function isLeavingLava(bot: Bot): boolean {
  return Boolean(reflexes.get(bot)?.walk);
}

/** Calls `tell` when the reflex takes the body over. Returns how to stop listening. */
export function onLavaEscape(bot: Bot, tell: () => void): () => void {
  const listeners = reflexes.get(bot)?.listeners;
  listeners?.add(tell);
  return () => void listeners?.delete(tell);
}

/** Waits until the reflex is done with the body, and says how it last ended. Nothing when it is not after `timeoutMs`. */
export async function waitUntilClearOfLava(
  bot: Bot,
  signal?: AbortSignal,
  timeoutMs = CLEAR_WAIT_MS,
): Promise<LavaEscape | undefined> {
  const reflex = reflexes.get(bot);
  if (!reflex?.walk || signal?.aborted) return reflex?.last;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      reflex.waiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve(reflex.walk ? undefined : reflex.last);
    };
    const timer = setTimeout(done, timeoutMs);
    reflex.waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}
