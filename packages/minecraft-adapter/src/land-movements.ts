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
  toPlace: Array<{ useOne?: boolean }>;
  parkour?: boolean;
};
type RouteBlock = { physical: boolean; safe: boolean; liquid: boolean; position?: Vec3 };
type Direction = { x: number; z: number };

/** The parts of the pathfinder's Movements that are used or replaced here. */
export type RoutePlanner = {
  entityCost?: number;
  exclusionAreasStep?: Array<(block: { position?: Vec3; name?: string }) => number>;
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

/** A bush hurts a little, so it is worth a detour, but not worth giving the trip up. */
const BUSH_COST = 20;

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

function isSafeMove(bot: Bot, from: Vec3, move: RouteMove): boolean {
  // Digging and building routes change the blocks this would look at.
  if (move.toBreak.length > 0 || move.toPlace.some((place) => !place.useOne)) return true;
  if (!isSafeStep(bot, from, move)) return false;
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
 * Keeps the hazards that would stop a trip half-way out of its route, so that a way round is found
 * if there is one. The checks during the trip stay as they are.
 */
export function planLandRoutes(bot: Bot, planner: RoutePlanner): void {
  const neighbors = planner.getNeighbors.bind(planner);
  planner.getNeighbors = (node) => {
    const moves = neighbors(node);
    for (const dir of DIRECTIONS) {
      const down = stepDown(planner, node, dir);
      if (down) moves.push(down);
    }
    return moves.filter((move) => isSafeMove(bot, node, move));
  };
  planner.exclusionAreasStep?.push((block) => (block.name === "sweet_berry_bush" ? BUSH_COST : 0));
}
