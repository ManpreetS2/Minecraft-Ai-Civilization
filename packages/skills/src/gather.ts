import { fail, ok, retry, type ActionResult, type ErrorCode, type Vec3 } from "@civ/shared";
import {
  navigationBackend,
  retreatFromHazard,
  shouldBlacklistTarget,
  type BrokenBy,
} from "@civ/minecraft-adapter";
import { refuseAccidentalPropertyBreak } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { findBlock } from "./observe.js";
import { digUnlessAborted, goneNote } from "./dig-abort.js";
import { lookAtPosition } from "./look.js";
import { moveTo } from "./movement.js";
import { floorCell, isStandingInLiquid, isWaterName } from "./fish.js";

export function botWorldGetter(bot: SkillContext["bot"]) {
  return (pos: Vec3) => {
    const block = (bot as Partial<SkillContext["bot"]>).blockAt?.call(
      bot,
      new Vec3Class(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
    );
    if (!block) return undefined;
    return { name: block.name, boundingBox: block.boundingBox };
  };
}

/** Leave the water at or below this oxygen level (a few breaths above the reflex's critical 4). */
export const OXYGEN_LEAVE_WATER_AT = 6;

/** Water plants fill their cell with water. */
export const UNDERWATER_PLANTS = new Set(["kelp", "kelp_plant", "seagrass", "tall_seagrass"]);

export function inWater(pos: Vec3, getBlock: (pos: Vec3) => { name: string } | undefined): boolean {
  return [pos, { ...pos, y: pos.y + 1 }].some((cell) => {
    const name = getBlock(cell)?.name;
    return isWaterName(name) || UNDERWATER_PLANTS.has(name ?? "");
  });
}

/** True when the citizen's feet or head are in liquid. */
export function isSubmerged(ctx: SkillContext): boolean {
  const here = ctx.bot.entity?.position;
  if (!here) return false;
  const get = botWorldGetter(ctx.bot);
  return isStandingInLiquid(here, get) || inWater(floorCell(here), get);
}

/**
 * Walk out of liquid when the citizen is in it. Returns true when still in liquid afterwards.
 * `awayFrom` biases the retreat heading away from a dig target.
 */
export async function leaveLiquid(ctx: SkillContext, awayFrom?: Vec3): Promise<boolean> {
  if (!isSubmerged(ctx)) return false;
  const bot = ctx.bot;
  const here = bot.entity?.position;
  if (!here) return false;
  const get = botWorldGetter(bot);
  const cell = floorCell(here);
  let heading = awayFrom
    ? { dx: Math.sign(here.x - awayFrom.x) || 1, dz: Math.sign(here.z - awayFrom.z) || 0 }
    : undefined;
  if (!heading) {
    // Head for the nearest dry neighbour: the retreat moves backwards from its heading.
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const neighbour = { x: cell.x + dx, y: cell.y, z: cell.z + dz };
      if (!inWater(neighbour, get)) {
        heading = { dx: -dx, dz: -dz };
        break;
      }
    }
  }
  await retreatFromHazard(bot, heading ?? { dx: 1, dz: 0 }, ctx.signal);
  return isSubmerged(ctx);
}

/** Before reporting a result: a citizen in water with low oxygen gets out first. */
export async function leaveWaterIfLowOxygen(ctx: SkillContext): Promise<void> {
  const oxygen = ctx.bot.oxygenLevel ?? 20;
  if (oxygen > OXYGEN_LEAVE_WATER_AT) return;
  await leaveLiquid(ctx);
}

export function classifyStaleTarget(expected?: string, actual?: string): ErrorCode | undefined {
  if (!actual || actual === "air" || actual === "cave_air" || actual === "void_air")
    return "TARGET_GONE";
  if (expected && actual !== expected) return "TARGET_CHANGED";
  return undefined;
}

/**
 * Excavation-only: succeeds when the target block is verified gone.
 * Does **not** claim inventory acquisition — use `collectResource` for that.
 * A block that someone else broke first is a failure; `brokenBy` is set when that cannot be told.
 */
export async function mineBlock(
  ctx: SkillContext,
  names: string[],
  maxDistance = 32,
): Promise<
  ActionResult<{
    name: string;
    position: Vec3;
    excavated: true;
    resourceAcquired: false;
    brokenBy?: BrokenBy;
  }>
> {
  return retry(
    async () => {
      const started = Date.now();
      if (ctx.signal?.aborted) {
        return fail("CANCELLED", "Cancelled before mining", Date.now() - started, false, {
          workComplete: false,
        });
      }
      const found = await findBlock(ctx, names, maxDistance);
      if (!found.success) return found;
      const target = found.data.position;
      if (ctx.authorizeGatherBlock && !ctx.authorizeGatherBlock(target)) {
        return fail(
          "ACCESS_DENIED",
          "Gathering target is not authorized",
          Date.now() - started,
          false,
        );
      }
      const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, target, {
        timeoutMs: ctx.timeoutMs ?? 18_000,
        signal: ctx.signal,
      });
      if (!move.success) {
        if (shouldBlacklistTarget(move.code)) {
          ctx.body.unreachable.mark(target);
        }
        return move;
      }

      const bot = ctx.bot;
      // Day 2: Atlas drowned while gathering. Refuse dig while feet/head are in liquid.
      const stand = bot.entity?.position;
      if (
        stand &&
        isStandingInLiquid({ x: stand.x, y: stand.y, z: stand.z }, botWorldGetter(bot))
      ) {
        const away = {
          dx: Math.sign(stand.x - target.x) || 1,
          dz: Math.sign(stand.z - target.z) || 0,
        };
        await retreatFromHazard(bot, away, ctx.signal);
        const after = bot.entity?.position;
        if (
          after &&
          isStandingInLiquid({ x: after.x, y: after.y, z: after.z }, botWorldGetter(bot))
        ) {
          ctx.body.unreachable.mark(target, 20_000);
          return fail(
            "HAZARD_BLOCKED",
            "Standing in water after approach; refusing dig to avoid drowning",
            Date.now() - started,
            true,
            { position: { x: after.x, y: after.y, z: after.z }, workComplete: false },
          );
        }
      }
      const block = bot.blockAt(new Vec3Class(target.x, target.y, target.z));
      const stale = classifyStaleTarget(found.data.name, block?.name);
      if (stale) {
        ctx.body.unreachable.mark(target, 8_000);
        return fail(
          stale,
          "Target block disappeared or changed before mining",
          Date.now() - started,
          true,
        );
      }
      if (!block || block.name === "air") {
        return fail(
          "TARGET_GONE",
          "Target block disappeared before mining",
          Date.now() - started,
          true,
        );
      }
      const protectedBlock = refuseAccidentalPropertyBreak(block.name);
      if (!protectedBlock.ok) {
        return fail(protectedBlock.code, protectedBlock.error, Date.now() - started, false);
      }
      await lookAtPosition(ctx, target);
      let dug: Awaited<ReturnType<typeof digUnlessAborted>>;
      try {
        if (ctx.signal?.aborted) {
          return fail("CANCELLED", "Cancelled before dig", Date.now() - started, false, {
            workComplete: false,
          });
        }
        if (ctx.authorizeGatherBlock && !ctx.authorizeGatherBlock(target)) {
          return fail(
            "ACCESS_DENIED",
            "Gathering authorization changed before digging",
            Date.now() - started,
            false,
          );
        }
        dug = await digUnlessAborted(ctx, block);
        if (dug === "aborted") {
          return fail("CANCELLED", "Cancelled during dig", Date.now() - started, false, {
            workComplete: false,
          });
        }
      } catch (error) {
        ctx.body.unreachable.mark(target, 20_000);
        return fail(
          "DIG_FAILED",
          error instanceof Error ? error.message : String(error),
          Date.now() - started,
          true,
        );
      }
      const after = bot.blockAt(new Vec3Class(target.x, target.y, target.z));
      if (after && after.name === block.name) {
        return fail(
          "VERIFY_FAILED",
          `Block ${block.name} still present after dig`,
          Date.now() - started,
          true,
        );
      }
      if (dug === "other")
        return fail("TARGET_GONE", goneNote(block.name, dug), Date.now() - started, true);
      // Excavation verified only — callers must not treat this as inventory gain.
      return ok(
        {
          name: block.name,
          position: target,
          excavated: true as const,
          resourceAcquired: false as const,
          ...(dug === "unknown" ? { brokenBy: dug } : {}),
        },
        Date.now() - started,
      );
    },
    2,
    400,
    ctx.signal,
  );
}

export async function collectItem(
  ctx: SkillContext,
  itemName?: string,
  maxDistance = 16,
): Promise<ActionResult<{ collected: number }>> {
  const result = await pickUpNearbyItems(ctx, itemName, maxDistance);
  await leaveWaterIfLowOxygen(ctx);
  return result;
}

/** Minecraft's 500 ms pickup delay, and a little for the server's answer. */
const FRESH_DROP_MS = 700;
/** A step takes under half a second; much longer means the game stopped answering. */
const STEP_TOO_LONG_MS = 2_000;

/** One drop is not worth a longer walk: felled logs lay close by while 20 s went into one caught in the leaves. */
const WALK_TO_DROP_MS = 6_000;
/** How long a drop no way led to is left alone, for as long as it lies where it lay. */
const LEAVE_DROP_MS = 60_000;
type Drop = { id?: number; position: { x: number; y: number; z: number } };
const outOfReach = new WeakMap<object, Map<string, number>>();
const dropKey = ({ id, position }: Drop) =>
  `${id}@${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;

/** A drop from up the trunk is in the air for up to a second. No way leads to a place in the air. */
const FALL_MS = 1_500;
const ALMOST_DOWN = 0.3;
async function untilLanded(ctx: SkillContext, drops: Drop[]): Promise<void> {
  const falling = () =>
    drops.some(({ position: { x, y, z } }) => {
      const under = ctx.bot.blockAt?.(
        new Vec3Class(Math.floor(x), Math.floor(y - ALMOST_DOWN), Math.floor(z)),
        false,
      );
      return under?.name === "air";
    });
  const until = Date.now() + FALL_MS;
  while (falling() && Date.now() < until && !ctx.signal?.aborted)
    await new Promise((resolve) => setTimeout(resolve, 50));
}

/** To a block's middle; a little less than the server's limit. */
const LEAF_REACH = 4.3;

/**
 * Many trees carry leaves one block over the ground, and what falls at the trunk lies where no body fits. Leaves between
 * the body and the drop, at the height of its feet and head, come away by hand in half a second each.
 */
async function clearLowLeaves(ctx: SkillContext, drop: Drop["position"]): Promise<boolean> {
  const here = ctx.bot.entity?.position;
  if (!here || Math.abs(drop.y - here.y) > 1.3) return false;
  const feet = Math.floor(drop.y + 0.1);
  const far = Math.hypot(drop.x - here.x, drop.z - here.z);
  const seen = new Set<string>();
  let cleared = false;
  for (let along = 0; along <= far + 0.25; along += 0.25) {
    const part = far === 0 ? 0 : Math.min(1, along / far);
    // As wide as a body, or its shoulder still catches on the next cell.
    for (const side of [0, -0.3, 0.3])
      for (const y of [feet, feet + 1]) {
        const across = far === 0 ? { x: 0, z: 0 } : { x: here.z - drop.z, z: drop.x - here.x };
        const x = Math.floor(here.x + (drop.x - here.x) * part + (across.x / (far || 1)) * side);
        const z = Math.floor(here.z + (drop.z - here.z) * part + (across.z / (far || 1)) * side);
        const key = `${x},${y},${z}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const leaf = ctx.bot.blockAt?.(new Vec3Class(x, y, z));
        if (!leaf?.name.endsWith("_leaves")) continue;
        if (Math.hypot(x + 0.5 - here.x, y + 0.5 - here.y - 1.62, z + 0.5 - here.z) > LEAF_REACH)
          return cleared;
        if (ctx.signal?.aborted || ctx.authorizeGatherBlock?.({ x, y, z }) === false)
          return cleared;
        const dug = await digUnlessAborted(ctx, leaf).catch(() => undefined);
        if (!dug || dug === "aborted") return cleared;
        cleared = true;
      }
  }
  return cleared;
}

/** Near ones on the ground first; what hangs higher than a jump comes last. */
const effort = (from: Drop["position"], { position }: Drop) =>
  Math.hypot(position.x - from.x, position.z - from.z) + (position.y - from.y > 1.3 ? 100 : 0);

async function pickUpNearbyItems(
  ctx: SkillContext,
  itemName: string | undefined,
  maxDistance: number,
): Promise<ActionResult<{ collected: number }>> {
  const started = Date.now();
  const getBlock = botWorldGetter(ctx.bot);
  const bot = ctx.bot;
  const origin = bot.entity?.position;
  if (!origin) {
    return fail("NOT_CONNECTED", "Not spawned", Date.now() - started);
  }
  const before = bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
  const given = outOfReach.get(bot) ?? new Map<string, number>();
  outOfReach.set(bot, given);
  for (const [key, since] of given) if (started - since > LEAVE_DROP_MS) given.delete(key);
  const nearby = Object.values(bot.entities).filter((entity) => {
    if (!entity.position) return false;
    const raw = `${entity.name ?? ""} ${entity.displayName ?? ""}`.toLowerCase();
    const isItem =
      raw.includes("item") ||
      Boolean((entity as { getDroppedItem?: () => unknown }).getDroppedItem?.()) ||
      Boolean((entity as { item?: unknown }).item);
    if (!isItem) return false;
    if (origin.distanceTo(entity.position) > maxDistance) return false;
    if (given.has(dropKey(entity))) return false;
    // Never walk into water for a drop (Atlas drowned doing this).
    return !inWater(floorCell(entity.position), getBlock);
  });
  if (nearby.length === 0) {
    return fail(
      "ITEM_NOT_FOUND",
      `No dropped items nearby${itemName ? ` matching ${itemName}` : ""}`,
      Date.now() - started,
      true,
      {
        collected: 0,
        workComplete: false,
      },
    );
  }

  let reached = 0;
  const reachedDrops: Array<(typeof nearby)[number]> = [];
  await untilLanded(ctx, nearby);
  // Up on the leaves of a tree no way leads to it, and each try cost up to 20 s.
  const walkable = nearby.filter(({ position: { x, y, z } }) => {
    if (y - origin.y <= 1.3) return true;
    const under = bot.blockAt?.(
      new Vec3Class(Math.floor(x), Math.floor(y - 0.1), Math.floor(z)),
      false,
    );
    return !under?.name.endsWith("_leaves");
  });
  walkable.sort((a, b) => effort(origin, a) - effort(origin, b));
  for (const entity of walkable.slice(0, 8)) {
    if (ctx.signal?.aborted) break;
    const pos = entity.position;
    if (!pos) continue;
    const timeoutMs = Math.min(ctx.timeoutMs ?? WALK_TO_DROP_MS, WALK_TO_DROP_MS);
    const walk = () => moveTo({ ...ctx, timeoutMs }, { x: pos.x, y: pos.y, z: pos.z }, 1.2);
    let move = await walk();
    if (!move.success && (await clearLowLeaves(ctx, pos))) move = await walk();
    if (!move.success) {
      if (!ctx.signal?.aborted) given.set(dropKey(entity), Date.now());
      continue;
    }
    reached += 1;
    reachedDrops.push(entity);
  }
  // A fresh drop cannot be picked up for its first 500 ms, so standing on it is not yet proof that it gives nothing.
  const total = () => bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
  const lying = () => reachedDrops.filter((entity) => bot.entities[entity.id]);
  const arrived = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 250));
  while (
    reached > 0 &&
    (total() <= before || lying().length > 0) &&
    !ctx.signal?.aborted &&
    Date.now() - arrived < FRESH_DROP_MS
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  // A walk counts as arrived up to 1.6 blocks away, and the body reaches 1.4: step onto what still lies there.
  for (const entity of lying()) {
    if (ctx.signal?.aborted) break;
    const cell = floorCell(entity.position);
    if (inWater(cell, getBlock)) continue;
    const stepStarted = Date.now();
    const stepped = await navigationBackend().stepIntoCell?.(bot, cell, { signal: ctx.signal });
    if (Date.now() - stepStarted > STEP_TOO_LONG_MS) break;
    if (stepped) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const after = total();
  const collected = Math.max(0, after - before);
  if (ctx.signal?.aborted && collected === 0) {
    return fail("CANCELLED", "Pickup cancelled for this citizen", Date.now() - started, false, {
      collected: 0,
      reached,
      workComplete: false,
    });
  }
  if (ctx.signal?.aborted) {
    return fail(
      "INTERRUPTED",
      "Pickup interrupted after partial inventory gain",
      Date.now() - started,
      true,
      {
        collected,
        reached,
        workComplete: false,
      },
    );
  }
  if (collected === 0) {
    return fail(
      "ITEM_NOT_FOUND",
      reached === 0
        ? "Could not reach dropped items"
        : "Reached drops but inventory did not increase",
      Date.now() - started,
      true,
      {
        collected: 0,
        reached,
        workComplete: false,
      },
    );
  }
  return ok({ collected }, Date.now() - started);
}
