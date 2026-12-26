import { createRequire } from "node:module";
import type { Vec3 } from "@civ/shared";

const require = createRequire(import.meta.url);

export type RouteMove = Vec3 & {
  cost: number;
  remainingBlocks: number;
  toBreak: unknown[];
  toPlace: Array<Vec3 & { dx: number; dy: number; dz: number; useOne?: boolean }>;
  parkour?: boolean;
  /** "x,y,z" of the cell it leads to. Unlike the coordinates it never changes. */
  hash?: string;
};
export type RouteBlock = {
  physical: boolean;
  safe: boolean;
  liquid: boolean;
  /** Where its top is, as a height in the world. */
  height: number;
  climbable?: boolean;
  position?: Vec3;
  name?: string;
  shapes?: number[][];
  getProperties?: () => { open?: boolean; half?: string; facing?: string };
};
export type Direction = { x: number; z: number };

/** The parts of the pathfinder's Movements that are used or replaced here. */
export type RoutePlanner = {
  getNeighbors(node: RouteMove): RouteMove[];
  getBlock(pos: Vec3, dx: number, dy: number, dz: number): RouteBlock;
  safeOrBreak(block: RouteBlock, toBreak: unknown[]): number;
  getNumEntitiesAt(pos: Vec3, dx: number, dy: number, dz: number): number;
};

export const Move = require("mineflayer-pathfinder/lib/move") as new (
  x: number,
  y: number,
  z: number,
  remainingBlocks: number,
  cost: number,
  toBreak?: unknown[],
  toPlace?: RouteMove["toPlace"],
) => RouteMove;
