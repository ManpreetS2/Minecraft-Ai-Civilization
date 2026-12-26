import type { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";
import {
  aimThroughDoorways,
  careForDoors,
  leavesDoorFreely,
  mayUseDoor,
  standsOnGate,
  throughDoor,
} from "./doors.js";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import {
  Move,
  type Direction,
  type RouteBlock,
  type RouteMove,
  type RoutePlanner,
} from "./route-move.js";

const DIRECTIONS: Direction[] = [
  { x: -1, z: 0 },
  { x: 1, z: 0 },
  { x: 0, z: -1 },
  { x: 0, z: 1 },
];

/** Hurts or holds a body that only brushes past it. */
export const HARMS_ON_TOUCH: ReadonlySet<string> = new Set([
  "cactus",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "sweet_berry_bush",
  "wither_rose",
  "cobweb",
  "powder_snow",
]);

function nameAt(bot: Bot, x: number, y: number, z: number): string | undefined {
  return bot.blockAt(new Vec3Class(x, y, z))?.name;
}

/** The body is 0.6 wide: cutting a corner takes it through both cells beside the diagonal. */
function cornerHarms(bot: Bot, from: Vec3, to: Vec3): boolean {
  if (from.x === to.x || from.z === to.z) return false;
  const y = Math.max(from.y, to.y);
  for (const level of [y, y + 1]) {
    if (HARMS_ON_TOUCH.has(nameAt(bot, from.x, level, to.z) ?? "")) return true;
    if (HARMS_ON_TOUCH.has(nameAt(bot, to.x, level, from.z) ?? "")) return true;
  }
  return false;
}

/** The cells beside a diagonal step, which part of the body passes over. */
function cornerCells(from: Vec3, to: Vec3): Vec3[] {
  if (from.x === to.x || from.z === to.z) return [];
  const y = Math.max(from.y, to.y);
  return [
    { x: from.x, y, z: to.z },
    { x: to.x, y, z: from.z },
  ];
}

/**
 * Whether the body can go straight from one cell of a route to the next without part of it being over
 * a drop, lava or anything else a trip is stopped for.
 */
export function isSafeStep(bot: Bot, from: Vec3, to: Vec3): boolean {
  if (cellIsUnsafeToEnter(bot, to)) return false;
  if (jumpsOverUnsafeCell(bot, from, to)) return false;
  return !cornerCells(from, to).some((cell) => cellIsUnsafeToEnter(bot, cell));
}

/** A jump is only as safe as what it passes over: any delay on the way, and the body lands there. */
function jumpsOverUnsafeCell(bot: Bot, from: Vec3, to: Vec3): boolean {
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.z - from.z));
  const dx = Math.sign(to.x - from.x);
  const dz = Math.sign(to.z - from.z);
  for (let step = 1; step < steps; step += 1) {
    const cell = { x: from.x + dx * step, y: from.y, z: from.z + dz * step };
    if (cellIsUnsafeToEnter(bot, cell)) return true;
  }
  return false;
}

/** The top of a jump in 1.21.11, in blocks: a rise of 1.25 can be jumped, and the next higher one of 1.375 cannot. */
const JUMP = 1.2522;
/** A higher rise than this takes the whole jump, so nothing may be in the way of the head. */
const EASY_JUMP = 1.2;

/** Where the feet are on this cell, with what lies in it. The pathfinder takes snow of any depth for empty. */
function standsAt(bot: Bot, { x, y, z }: Vec3): number {
  const top = (level: number) => {
    const block = bot.blockAt(new Vec3Class(x, level, z)) as unknown as RouteBlock | null;
    return Math.max(0, ...(block?.shapes ?? []).map((shape) => shape[4]!));
  };
  return nameAt(bot, x, y, z) === "snow" ? y + top(y) : y - 1 + top(y - 1);
}

const BODY = { height: 1.8, halfWidth: 0.3 };

/** Is there anything between these two heights over a body that stands at this point? */
function isBlockedOver(bot: Bot, at: { x: number; z: number }, low: number, high: number): boolean {
  const reach = BODY.halfWidth - 1e-3;
  for (const x of new Set([Math.floor(at.x - reach), Math.floor(at.x + reach)]))
    for (const z of new Set([Math.floor(at.z - reach), Math.floor(at.z + reach)]))
      for (let y = Math.floor(low); y < high; y += 1) {
        const block = bot.blockAt(new Vec3Class(x, y, z)) as unknown as RouteBlock | null;
        const isHit = (block?.shapes ?? []).some(
          ([x0, y0, z0, x1, , z1]) =>
            x + x0! < at.x + reach &&
            x + x1! > at.x - reach &&
            z + z0! < at.z + reach &&
            z + z1! > at.z - reach &&
            y + y0! >= low - 1e-3 &&
            y + y0! < high - 1e-3,
        );
        if (isHit) return true;
      }
  return false;
}

/** With snow on top, a step of one block can be too high to jump, or the ceiling too low to jump that high. */
function isBuriedStep(bot: Bot, from: Vec3, to: Vec3): boolean {
  if (nameAt(bot, to.x, to.y, to.z) !== "snow" || to.y < from.y) return false;
  const start = standsAt(bot, from);
  const landing = standsAt(bot, to);
  const rise = landing - start;
  if (rise <= EASY_JUMP) return false;
  if (rise > JUMP) return true;
  const [head, highest] = [start + BODY.height, landing + BODY.height];
  const middle = (part: number) => ({
    x: from.x + (to.x - from.x) * part + 0.5,
    z: from.z + (to.z - from.z) * part + 0.5,
  });
  return (
    isBlockedOver(bot, middle(0), head, highest) ||
    isBlockedOver(bot, middle(0.5), head, highest) ||
    isBlockedOver(bot, middle(1), landing, highest)
  );
}

function isSafeMove(bot: Bot, from: Vec3, move: RouteMove): boolean {
  // Digging and building routes change the blocks this would look at.
  if (move.toBreak.length > 0 || move.toPlace.some((place) => !place.useOne)) return true;
  if (!isSafeStep(bot, from, move)) return false;
  if (isBuriedStep(bot, from, move)) return false;
  if (nameAt(bot, move.x, move.y - 1, move.z) === "cactus") return false;
  return !cornerHarms(bot, from, move);
}

/**
 * One block straight down in front. The pathfinder counts a drop from the block that is landed on, so
 * its limit of 1 rules this step out, and it could only go down a slope diagonally.
 */
function stepDown(planner: RoutePlanner, node: RouteMove, dir: Direction): RouteMove | undefined {
  const floor = planner.getBlock(node, dir.x, -2, dir.z);
  const landing = planner.getBlock(node, dir.x, -1, dir.z);
  if (!floor.physical || !landing.safe || landing.liquid) return undefined;
  if (planner.getBlock(node, 0, 0, 0).liquid) return undefined;
  let cost = 1;
  for (const dy of [1, 0, -1]) {
    cost += planner.safeOrBreak(planner.getBlock(node, dir.x, dy, dir.z), []);
    if (cost > 100) return undefined;
  }
  return new Move(node.x + dir.x, node.y - 1, node.z + dir.z, node.remainingBlocks, cost);
}

/** Every cell around a column. The body is 0.6 wide, and sways on its way down. */
const AROUND = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => ({ x, z })));
/** Longer ones are not climbed down: nobody would look that far. */
const LONGEST_CLIMB = 64;

/**
 * What is wrong with the way down from a cell with a ladder or vine, looked at before the first step on it: every cell
 * that the body can touch, down to the ground or to the first ledge where it can get off.
 */
function whatStopsClimb(bot: Bot, planner: RoutePlanner, top: Vec3): string | undefined {
  for (let y = top.y; y > top.y - LONGEST_CLIMB; y -= 1) {
    const feet = { x: top.x, y, z: top.z };
    for (const level of [y, y + 1]) {
      for (const side of AROUND) {
        const name = nameAt(bot, top.x + side.x, level, top.z + side.z);
        if (name === undefined) return "is not loaded yet";
        if (HARMS_ON_TOUCH.has(name)) return `passes ${name}`;
      }
    }
    const below = planner.getBlock(feet, 0, -1, 0);
    const here = planner.getBlock(feet, 0, 0, 0);
    if (here.liquid) return below.physical ? undefined : "ends in deep water";
    if (below.climbable) {
      if (y < top.y && DIRECTIONS.some((dir) => canGetOff(bot, planner, feet, dir)))
        return undefined;
      continue;
    }
    if (cellIsUnsafeToEnter(bot, feet)) return "ends above a drop or something that burns";
    // Otherwise one block further down, off the last rung or over a missing one.
    if (below.physical) {
      const floor = nameAt(bot, top.x, y - 1, top.z) ?? "";
      return HARMS_ON_TOUCH.has(floor) ? `ends on ${floor}` : undefined;
    }
  }
  return "is too long";
}

function canGetOff(bot: Bot, planner: RoutePlanner, from: Vec3, dir: Direction): boolean {
  const to = { x: from.x + dir.x, y: from.y, z: from.z + dir.z };
  return (
    planner.getBlock(to, 0, -1, 0).physical &&
    !HARMS_ON_TOUCH.has(nameAt(bot, to.x, to.y - 1, to.z) ?? "") &&
    planner.getBlock(to, 0, 0, 0).safe &&
    planner.getBlock(to, 0, 1, 0).safe &&
    !cellIsUnsafeToEnter(bot, to)
  );
}

/** Any step, level or down, that leaves the body hanging on a ladder or vine: from there it slides on down. */
function startsUnsafeClimb(bot: Bot, planner: RoutePlanner, from: Vec3, to: Vec3): boolean {
  if (to.y > from.y) return false;
  const here = planner.getBlock(to, 0, 0, 0);
  const below = planner.getBlock(to, 0, -1, 0);
  if (!below.climbable && !(here.climbable && !below.physical)) return false;
  return !isSafeClimb(bot, planner, here.climbable ? to : { x: to.x, y: to.y - 1, z: to.z });
}

/**
 * Is this a way up from the ladder or vine that the body hangs on, with nothing harmful beside any of it? Then lava right
 * below the body is no reason to stay: the way leads away from it.
 */
export function climbsAway(bot: Bot, path: readonly Vec3[]): boolean {
  const body = bot.entity;
  if (!body?.position || body.onGround) return false;
  const cellOf = ({ x, y, z }: Vec3) => ({
    x: Math.floor(x),
    y: Math.floor(y + 0.01),
    z: Math.floor(z),
  });
  const isClimb = ({ x, y, z }: Vec3) => ["ladder", "vine"].includes(nameAt(bot, x, y, z) ?? "");
  const here = cellOf(body.position);
  if (!isClimb(here)) return false;
  const ahead = path
    .map(cellOf)
    .filter((cell) => cell.x !== here.x || cell.y !== here.y || cell.z !== here.z);
  const first = ahead[0];
  if (!first || first.x !== here.x || first.z !== here.z) return false;
  return ahead.every(
    (cell) =>
      cell.y > here.y &&
      (!isClimb(cell) ||
        [cell.y, cell.y + 1].every((y) =>
          AROUND.every(
            (side) => !HARMS_ON_TOUCH.has(nameAt(bot, cell.x + side.x, y, cell.z + side.z) ?? ""),
          ),
        )),
  );
}

type Climbs = { at: number; known: Map<string, string | undefined>; refused?: string };
const climbs = new WeakMap<Bot, Climbs>();
/** Blocks change, so what was seen of a way down is not kept for long. */
const CLIMB_MEMORY_MS = 250;

function isSafeClimb(bot: Bot, planner: RoutePlanner, cell: Vec3): boolean {
  let memory = climbs.get(bot);
  if (!memory || Date.now() - memory.at > CLIMB_MEMORY_MS) {
    memory = { ...memory, at: Date.now(), known: new Map() };
    climbs.set(bot, memory);
  }
  const key = `${cell.x} ${cell.y} ${cell.z}`;
  if (!memory.known.has(key)) memory.known.set(key, whatStopsClimb(bot, planner, cell));
  const why = memory.known.get(key);
  if (why) memory.refused ??= `the way down at ${key} ${why}`;
  return !why;
}

/** Why a ladder or vine was not climbed down since this was last asked, for the reason a failed trip gives. */
export function refusedClimb(bot: Bot): string | undefined {
  const memory = climbs.get(bot);
  const refused = memory?.refused;
  if (memory) delete memory.refused;
  return refused;
}

/**
 * Down a ladder or vine, and onto the top of one. The pathfinder only knows the way up. Below the
 * last rung the check for a drop applies as anywhere else.
 */
function climbDown(planner: RoutePlanner, node: RouteMove): RouteMove[] {
  const moves: RouteMove[] = [];
  const add = (dir: Direction, dy: number) => {
    let cost = 1;
    for (const level of dy === 0 ? [0, 1] : [dy]) {
      cost += planner.safeOrBreak(planner.getBlock(node, dir.x, level, dir.z), []);
    }
    if (cost > 100) return;
    moves.push(new Move(node.x + dir.x, node.y + dy, node.z + dir.z, node.remainingBlocks, cost));
  };
  if (planner.getBlock(node, 0, -1, 0).climbable) add({ x: 0, z: 0 }, -1);
  for (const dir of DIRECTIONS) {
    const top = planner.getBlock(node, dir.x, -1, dir.z);
    if (top.climbable && !top.physical) add(dir, 0);
  }
  return moves;
}

/** How far from the middle of its cell the body climbs down a ladder. Closer, it touches the rungs. */
const CLEAR_OF_RUNGS = 0.15;
const LADDER_FRONT: Record<string, { x: number; z: number }> = {
  west: { x: -1, z: 0 },
  east: { x: 1, z: 0 },
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
};

/**
 * Walking against a ladder climbs it, and a body in the middle of the cell is already next to the rungs:
 * on the way down it kept climbing back up. So the way down runs a little further from the wall.
 */
function aimDownLadders(bot: Bot, path: Vec3[]): void {
  path.forEach((node, index) => {
    const next = path[index + 1];
    const previous = path[index - 1];
    if (!(next && next.y < node.y) && !(previous && previous.y > node.y)) return;
    const cell = new Vec3Class(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
    const block = bot.blockAt(cell) as unknown as RouteBlock | null;
    const front = block?.name === "ladder" && LADDER_FRONT[block.getProperties?.().facing ?? ""];
    if (!front) return;
    node.x = cell.x + 0.5 + front.x * CLEAR_OF_RUNGS;
    node.z = cell.z + 0.5 + front.z * CLEAR_OF_RUNGS;
  });
}

/** The body as the physics works on it. */
type BodyState = { pos: Vec3; vel: Vec3 };

const BODY_HEIGHT = 1.8;
/** A hair under 0.3: a body that leans on a wall is not in the block behind that wall. */
const BODY_HALF_WIDTH = 0.299;

/** Is a body that stands at `pos`, between `fromY` and its height, in lava, fire or anything else that harms? */
function touchesHarm(bot: Bot, { x, y, z }: Vec3, fromY = y, height = BODY_HEIGHT): boolean {
  for (let level = Math.floor(fromY); level <= Math.floor(y + height); level += 1) {
    for (const dx of [-BODY_HALF_WIDTH, BODY_HALF_WIDTH]) {
      for (const dz of [-BODY_HALF_WIDTH, BODY_HALF_WIDTH]) {
        const name = nameAt(bot, Math.floor(x + dx), level, Math.floor(z + dz));
        if (HARMS_ON_TOUCH.has(name ?? "")) return true;
      }
    }
  }
  return false;
}

/**
 * A body on a ladder or vine slides down by itself unless it is climbing, also after its trip has ended. If the way down
 * has become unsafe, it holds on, by sneaking, until it is off the ladder or the way is safe again. It can still climb
 * like that. Asked right before each step of the physics, because a trip lets go of all keys when it starts and stops,
 * and every tick without them costs height. What is left of its trip cannot push it off the ladder over the drop, or into
 * anything that harms. If its head is in that already, it slides down out of it.
 */
function careOnClimbs(bot: Bot, planner: () => RoutePlanner): void {
  const { physics } = bot as unknown as {
    physics?: { simulatePlayer?: (state: BodyState, ...rest: unknown[]) => BodyState };
  };
  const simulate = physics?.simulatePlayer?.bind(physics);
  if (!physics || !simulate) return;
  const isWorseBelow = ({ x, y, z }: Vec3): boolean => {
    const cell = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    const below = planner().getBlock(cell, 0, -1, 0);
    const feetBelow = { x, y: cell.y - 1, z };
    return (
      touchesHarm(bot, feetBelow, feetBelow.y, 0) ||
      (!below.climbable && cellIsUnsafeToEnter(bot, cell))
    );
  };
  const hangsOverDanger = (): boolean => {
    const body = bot.entity;
    if (!body?.position || body.onGround) return false;
    const { x, y, z } = body.position;
    const cell = new Vec3Class(Math.floor(x), Math.floor(y), Math.floor(z));
    if (!planner().getBlock(cell, 0, 0, 0).climbable) return false;
    // In fire already: down it goes, unless the next step down is as bad. Further down it can still hold on.
    if (touchesHarm(bot, body.position)) return isWorseBelow(body.position);
    return !isSafeClimb(bot, planner(), cell);
  };
  /** On a ladder or vine, or on or above its last rung. Not at its foot, where the body can walk. */
  const onClimb = (pos: Vec3): boolean => {
    const cell = new Vec3Class(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
    const isClimb = (dy: number) => Boolean(planner().getBlock(cell, 0, dy, 0).climbable);
    if (isClimb(-1)) return true;
    // Its trip can also try a hop from the last rung, which passes over the cell above that.
    return !bot.entity.onGround && (isClimb(0) || isClimb(-2));
  };
  let holding = false;
  physics.simulatePlayer = (state, ...rest) => {
    const hold = hangsOverDanger();
    if (hold ? !bot.getControlState("sneak") : holding) {
      holding = hold;
      bot.setControlState("sneak", hold);
    }
    const { x, y, z } = state.pos;
    const before = { x, y, z };
    const climbs = onClimb(before);
    // Its head is in it: a trip that has not noticed yet would press on up.
    if (climbs && touchesHarm(bot, bot.entity.position, bot.entity.position.y + 1)) {
      for (const key of ["forward", "jump"] as const) {
        if (bot.getControlState(key)) bot.setControlState(key, false);
      }
    }
    const after = simulate(state, ...rest);
    // A trip notices what has come into its way, but only after some more steps.
    if (climbs) {
      const aside = { x: after.pos.x, y, z: after.pos.z };
      // Not over it either, where the body would come down into it.
      if (touchesHarm(bot, aside, y - 1) && !touchesHarm(bot, before, y - 1)) {
        Object.assign(after.pos, { x, z });
        Object.assign(after.vel, { x: 0, z: 0 });
      }
      if (touchesHarm(bot, after.pos) && !touchesHarm(bot, before)) {
        Object.assign(after.pos, before);
        Object.assign(after.vel, { x: 0, y: 0, z: 0 });
      }
    }
    if (!hold) return after;
    const cell = { x: Math.floor(after.pos.x), y: Math.floor(y), z: Math.floor(after.pos.z) };
    const stays = cell.x === Math.floor(x) && cell.z === Math.floor(z);
    if (!stays && cellIsUnsafeToEnter(bot, cell)) {
      Object.assign(after.pos, { x, z });
      Object.assign(after.vel, { x: 0, z: 0 });
    }
    return after;
  };
}

const prepared = new WeakMap<Bot, RoutePlanner>();
/**
 * A route is handed out also while the search for it goes on, and the pathfinder then moves its steps from the corner
 * of their cells to where the body will stand. Searched on from there, a straight step looks like a diagonal one, and
 * the way on through a door is lost. So the search goes on from the cell as it was.
 */
function asSearched(node: RouteMove): RouteMove {
  const [x, y, z] = (node.hash ?? "").split(",").map(Number);
  if (x === undefined || y === undefined || z === undefined) return node;
  if (x === node.x && y === node.y && z === node.z) return node;
  return Object.assign(Object.create(node) as RouteMove, { x, y, z });
}

/**
 * Keeps the hazards that would stop a trip half-way out of its route, so that a way round is found
 * if there is one. The checks during the trip stay as they are.
 */
export function planLandRoutes(bot: Bot, planner: RoutePlanner): void {
  const known = prepared.has(bot);
  prepared.set(bot, planner);
  if (!known) {
    careOnClimbs(bot, () => prepared.get(bot)!);
    careForDoors(bot);
    // Heard before the pathfinder takes the first step along the route.
    (bot as unknown as EventEmitter).prependListener("path_update", (route: { path?: Vec3[] }) => {
      aimThroughDoorways(bot, route.path ?? []);
      aimDownLadders(bot, route.path ?? []);
    });
  }
  const neighbors = planner.getNeighbors.bind(planner);
  planner.getNeighbors = (searched) => {
    const node = asSearched(searched);
    const moves = [...neighbors(node), ...climbDown(planner, node)];
    for (const dir of DIRECTIONS) {
      const down = stepDown(planner, node, dir);
      if (down) moves.push(down);
      moves.push(...throughDoor(planner, node, dir));
    }
    return moves.filter(
      (move) =>
        isSafeMove(bot, node, move) &&
        !startsUnsafeClimb(bot, planner, node, move) &&
        leavesDoorFreely(planner, node, move) &&
        !standsOnGate(bot, move) &&
        mayUseDoor(bot, node, move),
    );
  };
}
