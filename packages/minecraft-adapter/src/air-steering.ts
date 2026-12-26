import type { Bot } from "mineflayer";
import type { Vec3 } from "@civ/shared";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { isVerifiedStanding } from "./interaction.js";

/** Movement in the air per tick, in blocks: what sprinting adds, what is kept, and how the fall goes. */
const PUSH = 0.0255;
const KEPT = 0.91;
const GRAVITY = 0.08;
const FALL_KEPT = 0.98;
/** Blocks around the landing, and directions to push in, that are looked at. */
const REACH = 3;
const DIRECTIONS = 16;

type Flat = { x: number; z: number };

const cellAt = (at: Flat, y: number): Vec3 => ({ x: Math.floor(at.x), y, z: Math.floor(at.z) });

/** Ticks until the feet are back at `level`; 0 if they are below it for good. */
function ticksInAir(y: number, speed: number, level: number): number {
  let ticks = 0;
  let last = 0;
  for (let height = y; ticks < 60 && (height > level || speed > 0);) {
    height += speed;
    speed = (speed - GRAVITY) * FALL_KEPT;
    ticks += 1;
    if (height >= level) last = ticks;
  }
  return last;
}

/** Where the body comes down after `ticks`, pushing in one direction all the way or not at all. */
function landing(from: Flat, speed: Flat, ticks: number, push: Flat = { x: 0, z: 0 }): Flat {
  let { x, z } = from;
  let { x: vx, z: vz } = speed;
  for (let tick = 0; tick < ticks; tick += 1) {
    vx += push.x * PUSH;
    vz += push.z * PUSH;
    x += vx;
    z += vz;
    vx *= KEPT;
    vz *= KEPT;
  }
  return { x, z };
}

/** How far a point is outside a cell; 0 inside it. */
function outside(at: Flat, cell: Vec3): number {
  const dx = Math.max(cell.x - at.x, at.x - cell.x - 1, 0);
  const dz = Math.max(cell.z - at.z, at.z - cell.z - 1, 0);
  return Math.max(dx, dz);
}

/**
 * Steers a body that was knocked into the air and would come down in a hole or on something that hurts, so that it comes
 * down on safe ground as near as it can to the last safe cell, or misses it by as little as it can. Says whether it
 * steered. On the ground it does nothing: every refusal and stop there stays as it is.
 */
export function steerToSafety(bot: Bot, lastSafe: Vec3 | undefined): boolean {
  const body = bot.entity;
  if (!lastSafe || !body?.position || !body.velocity || body.onGround) return false;
  const { position, velocity } = body;
  const level = Math.floor(lastSafe.y + 0.01);
  const ticks = ticksInAir(position.y, velocity.y, level);
  if (ticks === 0) return false;
  const drift = landing(position, velocity, ticks);
  if (!cellIsUnsafeToEnter(bot, cellAt(drift, level))) return false;

  const known = new Map<string, boolean>();
  const isSafe = (cell: Vec3) => {
    const key = `${cell.x},${cell.z}`;
    const safe =
      known.get(key) ??
      (isVerifiedStanding(bot, cell, { fromY: level, maxDrop: 0 }) &&
        !cellIsUnsafeToEnter(bot, cell));
    known.set(key, safe);
    return safe;
  };
  let best: { yaw: number; short: number; away: number } | undefined;
  for (let i = 0; i < DIRECTIONS; i += 1) {
    const yaw = (i * 2 * Math.PI) / DIRECTIONS;
    const at = landing(position, velocity, ticks, { x: -Math.sin(yaw), z: -Math.cos(yaw) });
    const away = Math.hypot(at.x - lastSafe.x, at.z - lastSafe.z);
    for (let dx = -REACH; dx <= REACH; dx += 1) {
      for (let dz = -REACH; dz <= REACH; dz += 1) {
        const cell = cellAt({ x: at.x + dx, z: at.z + dz }, level);
        const short = outside(at, cell);
        if (best && (short > best.short || (short === best.short && away >= best.away))) continue;
        if (isSafe(cell)) best = { yaw, short, away };
      }
    }
  }
  if (!best) return false;
  void bot.look(best.yaw, 0, true);
  for (const control of ["jump", "back", "left", "right"] as const) {
    bot.setControlState(control, false);
  }
  bot.setControlState("forward", true);
  bot.setControlState("sprint", true);
  return true;
}
