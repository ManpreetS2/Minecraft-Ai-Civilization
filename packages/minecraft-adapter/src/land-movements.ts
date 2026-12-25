import type { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";

const require = createRequire(import.meta.url);

type RouteMove = Vec3 & {
  cost: number;
  remainingBlocks: number;
  toBreak: unknown[];
  toPlace: Array<Vec3 & { dx: number; dy: number; dz: number; useOne?: boolean }>;
  parkour?: boolean;
};
type RouteBlock = {
  physical: boolean;
  safe: boolean;
  liquid: boolean;
  climbable?: boolean;
  position?: Vec3;
  name?: string;
  shapes?: number[][];
  getProperties?: () => { open?: boolean; half?: string; facing?: string };
};
type Direction = { x: number; z: number };

/** The parts of the pathfinder's Movements that are used or replaced here. */
export type RoutePlanner = {
  getNeighbors(node: RouteMove): RouteMove[];
  getBlock(pos: Vec3, dx: number, dy: number, dz: number): RouteBlock;
  safeOrBreak(block: RouteBlock, toBreak: unknown[]): number;
  getNumEntitiesAt(pos: Vec3, dx: number, dy: number, dz: number): number;
};

const Move = require("mineflayer-pathfinder/lib/move") as new (
  x: number,
  y: number,
  z: number,
  remainingBlocks: number,
  cost: number,
  toBreak?: unknown[],
  toPlace?: RouteMove["toPlace"],
) => RouteMove;

const DIRECTIONS: Direction[] = [
  { x: -1, z: 0 },
  { x: 1, z: 0 },
  { x: 0, z: -1 },
  { x: 0, z: 1 },
];

/** Hurts or holds a body that only brushes past it. */
const HARMS_ON_TOUCH = new Set([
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

function isSafeMove(bot: Bot, from: Vec3, move: RouteMove): boolean {
  // Digging and building routes change the blocks this would look at.
  if (move.toBreak.length > 0 || move.toPlace.some((place) => !place.useOne)) return true;
  if (cellIsUnsafeToEnter(bot, move)) return false;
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

/** Opening a door takes a moment, so a way round of a few steps is as good. */
const OPEN_DOOR_COST = 4;

function isDoor(block: RouteBlock): boolean {
  return Boolean(block.name?.endsWith("_door"));
}

/** A door is a thin panel on one side of its cell. Is the middle of the cell free along `dir`? */
function laneIsFree(door: RouteBlock, dir: Direction): boolean {
  // The body is 0.6 wide and walks along the middle.
  const [low, high] = dir.x !== 0 ? [2, 5] : [0, 3];
  return (door.shapes ?? []).every((shape) => shape[low]! >= 0.8 || shape[high]! <= 0.2);
}

/**
 * Into the cell of a door. The pathfinder takes every door, open or not, for a wall. A closed door is
 * opened once, by hand, so not an iron one. An open door is never closed to get past it.
 */
function throughDoor(
  planner: RoutePlanner,
  node: RouteMove,
  dir: Direction,
): RouteMove | undefined {
  const lower = planner.getBlock(node, dir.x, 0, dir.z);
  const upper = planner.getBlock(node, dir.x, 1, dir.z);
  if (!isDoor(lower) || lower.name !== upper.name) return undefined;
  const { open, half } = lower.getProperties?.() ?? {};
  if (half !== "lower" || !planner.getBlock(node, dir.x, -1, dir.z).physical) return undefined;
  const x = node.x + dir.x;
  const z = node.z + dir.z;
  if (laneIsFree(lower, dir)) return new Move(x, node.y, z, node.remainingBlocks, 1);
  if (open || lower.name === "iron_door") return undefined;
  const click = { x, y: node.y, z, dx: 0, dy: 0, dz: 0, useOne: true };
  return new Move(x, node.y, z, node.remainingBlocks, OPEN_DOOR_COST, [], [click]);
}

/** Out of the cell of a door: not through its panel, and not cutting the corner of its frame. */
function leavesDoorFreely(planner: RoutePlanner, node: RouteMove, move: RouteMove): boolean {
  const door = planner.getBlock(node, 0, 0, 0);
  if (!isDoor(door)) return true;
  const dir = { x: Math.sign(move.x - node.x), z: Math.sign(move.z - node.z) };
  if (dir.x !== 0 && dir.z !== 0) return false;
  if (dir.x === 0 && dir.z === 0) return true;
  // Opened on the way in, the panel stands along the way in, and so out of the way straight on.
  if (node.toPlace.some((place) => place.useOne)) return !laneIsFree(door, dir);
  return laneIsFree(door, dir);
}

/** The pathfinder aims for the top of whatever fills a cell. In a doorway that is the top of the door. */
function aimThroughDoorways(bot: Bot, path: Vec3[]): void {
  for (const node of path) {
    const cell = { x: Math.floor(node.x), y: Math.floor(node.y) - 1, z: Math.floor(node.z) };
    const door = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z)) as unknown as RouteBlock | null;
    if (!door || !isDoor(door) || door.getProperties?.().half !== "lower") continue;
    node.x = cell.x + 0.5;
    node.y = cell.y;
    node.z = cell.z + 0.5;
  }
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

const prepared = new WeakSet<Bot>();
const CLICK_ANSWER_MS = 2_000;
const STUBBORN_MS = 20_000;

/** Doors and gates that stayed as they were after a click, and until when to leave them alone. */
const stubborn = new WeakMap<Bot, Map<string, number>>();

function isStubborn(bot: Bot, cell: Vec3): boolean {
  return (stubborn.get(bot)?.get(`${cell.x},${cell.y},${cell.z}`) ?? 0) > Date.now();
}

/**
 * A click is over once it is sent, before the server has answered. Looking at the door too early shows it
 * still closed, and a second click would shut it again.
 */
function waitForDoors(bot: Bot): void {
  const activate = bot.activateBlock?.bind(bot);
  if (!activate) return;
  bot.activateBlock = async (block, ...rest) => {
    const openNow = (): unknown =>
      (bot.blockAt(block.position) as unknown as RouteBlock | null)?.getProperties?.().open;
    const isBarrier = block.name.endsWith("_door") || block.name.endsWith("_fence_gate");
    const before = isBarrier ? openNow() : undefined;
    await activate(block, ...rest);
    if (before === undefined) return;
    const deadline = Date.now() + CLICK_ANSWER_MS;
    while (openNow() === before) {
      if (Date.now() >= deadline) {
        const { x, y, z } = block.position;
        const cells = stubborn.get(bot) ?? new Map<string, number>();
        stubborn.set(bot, cells.set(`${x},${y},${z}`, Date.now() + STUBBORN_MS));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
}

/**
 * Keeps the hazards that would stop a trip half-way out of its route, so that a way round is found
 * if there is one. The checks during the trip stay as they are.
 */
export function planLandRoutes(bot: Bot, planner: RoutePlanner): void {
  if (!prepared.has(bot)) {
    prepared.add(bot);
    waitForDoors(bot);
    // Heard before the pathfinder takes the first step along the route.
    (bot as unknown as EventEmitter).prependListener("path_update", (route: { path?: Vec3[] }) => {
      aimThroughDoorways(bot, route.path ?? []);
      aimDownLadders(bot, route.path ?? []);
    });
  }
  const neighbors = planner.getNeighbors.bind(planner);
  planner.getNeighbors = (node) => {
    const moves = [...neighbors(node), ...climbDown(planner, node)];
    for (const dir of DIRECTIONS) {
      const down = stepDown(planner, node, dir);
      if (down) moves.push(down);
      const door = throughDoor(planner, node, dir);
      if (door) moves.push(door);
    }
    return moves.filter(
      (move) =>
        isSafeMove(bot, node, move) &&
        leavesDoorFreely(planner, node, move) &&
        !move.toPlace.some((place) => place.useOne && isStubborn(bot, place)),
    );
  };
}
