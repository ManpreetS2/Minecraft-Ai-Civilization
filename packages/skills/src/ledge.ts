/**
 * #115: tells a tree behind a drop the citizen may not take from one that is merely downhill.
 * Read-only: it chooses nothing about movement and relaxes no hazard guard.
 */
import { SAFE_FALL_MAX_DROP } from "@civ/minecraft-adapter";
import type { Vec3 } from "@civ/shared";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";

const SEARCH_RADIUS = 40;
/** Logs farther than this are not judged: the route to them may leave the search area. */
const JUDGE_RADIUS = 32;
const MAX_CELLS = 6_000;
const NEAR = 2;

/** Ground height (feet level) under a log, or undefined when no ground is found. */
export function groundUnderLog(ctx: SkillContext, position: Vec3): number | undefined {
  const x = Math.floor(position.x);
  const z = Math.floor(position.z);
  for (let stand = Math.floor(position.y), step = 0; step < 24; stand -= 1, step += 1) {
    const below = ctx.bot.blockAt(new Vec3Class(x, stand - 1, z))?.name;
    if (!below) return undefined;
    if (below === "air" || below === "cave_air") continue;
    if (below.endsWith("_log") || below.endsWith("_leaves")) continue;
    return stand;
  }
  return undefined;
}

/**
 * Where the citizen could walk in one-block steps up and drops no deeper than the safe fall.
 * Returns a test for "is this log's ground within reach of that walk". It answers yes whenever it
 * cannot rule a route out: unloaded terrain, its size limit, a ladder or vine, or a far log. A route
 * that leaves the search area and comes back is not seen.
 */
export function walkableGround(ctx: SkillContext): (log: Vec3) => boolean {
  const here = ctx.bot.entity?.position;
  if (!here) return () => true;
  let unknown = false;
  const names = new Map<string, { name: string; empty: boolean }>();
  const look = (x: number, y: number, z: number) => {
    const key = `${x},${y},${z}`;
    let found = names.get(key);
    if (!found) {
      const block = ctx.bot.blockAt(new Vec3Class(x, y, z));
      if (!block) unknown = true;
      if (block && /ladder|vine|scaffolding/.test(block.name)) unknown = true;
      found = { name: block?.name ?? "", empty: block?.boundingBox === "empty" };
      names.set(key, found);
    }
    return found;
  };
  // Leaves, doors and gates are counted as open, so doubt never writes a tree off.
  const solid = (x: number, y: number, z: number): boolean => {
    const { name, empty } = look(x, y, z);
    return !empty && !/_leaves$|_door$|_fence_gate$/.test(name);
  };
  const start = {
    x: Math.floor(here.x),
    y: Math.floor(here.y + 0.01),
    z: Math.floor(here.z),
  };
  const reached = new Map<string, number[]>([[`${start.x},${start.z}`, [start.y]]]);
  const queue = [start];
  for (let next = 0; next < queue.length; next += 1) {
    if (queue.length >= MAX_CELLS) return () => true;
    const cell = queue[next]!;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const x = cell.x + dx;
      const z = cell.z + dz;
      if (Math.abs(x - start.x) > SEARCH_RADIUS || Math.abs(z - start.z) > SEARCH_RADIUS) continue;
      for (let y = cell.y + 1; y >= cell.y - SAFE_FALL_MAX_DROP; y -= 1) {
        if (solid(x, y, z) || solid(x, y + 1, z)) continue;
        // Water carries a swimmer.
        if (!solid(x, y - 1, z) && look(x, y, z).name !== "water") continue;
        const column = reached.get(`${x},${z}`) ?? [];
        if (!column.includes(y)) {
          reached.set(`${x},${z}`, [...column, y]);
          queue.push({ x, y, z });
        }
        break;
      }
    }
  }
  return (log) => {
    const ground = groundUnderLog(ctx, log);
    if (ground === undefined || unknown) return true;
    if (Math.abs(log.x - start.x) > JUDGE_RADIUS || Math.abs(log.z - start.z) > JUDGE_RADIUS)
      return true;
    for (let dx = -NEAR; dx <= NEAR; dx += 1) {
      for (let dz = -NEAR; dz <= NEAR; dz += 1) {
        const column = reached.get(`${Math.floor(log.x) + dx},${Math.floor(log.z) + dz}`);
        if (column?.some((y) => y <= ground + SAFE_FALL_MAX_DROP)) return true;
      }
    }
    return false;
  };
}
