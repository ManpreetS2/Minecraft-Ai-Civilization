import { fail, ok, HOSTILE_MOB_NAMES, classifyEntityPresence, entityGoneMessage, type ActionResult } from "@civ/shared";
import type { SkillContext } from "./context.js";
import { flee, moveTo } from "./movement.js";
import { countItem, equipItem, pickupDroppedItem } from "./inventory-service.js";
import { cancelledResult, waitForSignal } from "./window-open.js";

const WEAPONS = [
  "netherite_sword",
  "diamond_sword",
  "iron_sword",
  "stone_sword",
  "golden_sword",
  "wooden_sword",
  "netherite_axe",
  "diamond_axe",
  "iron_axe",
  "stone_axe",
  "wooden_axe",
];

const FORBIDDEN = new Set([
  "player",
  "villager",
  "wandering_trader",
  "iron_golem",
  "snow_golem",
  "wolf",
  "cat",
  "allay",
]);

const ANIMALS = new Set(["cow", "pig", "chicken", "sheep", "horse", "donkey", "llama", "goat", "rabbit"]);

export function entityKey(name: string | undefined): string {
  return (name ?? "").toLowerCase().replace(/^minecraft:/, "");
}

export function isAttackAllowed(name: string | undefined, kind: "hostile" | "animal"): boolean {
  const key = entityKey(name);
  if (!key) return false;
  if (FORBIDDEN.has(key)) return false;
  if (["atlas", "maya", "theo", "ava", "kai", "mechprobe", "mechprobeb"].includes(key)) return false;
  if (kind === "hostile") return HOSTILE_MOB_NAMES.has(key) && key !== "creeper";
  return ANIMALS.has(key);
}

async function equipWeapon(ctx: SkillContext): Promise<string | undefined> {
  const held = ctx.bot.heldItem?.name;
  if (held && WEAPONS.includes(held)) return held;
  for (const name of WEAPONS) {
    if (!ctx.bot.inventory.items().some((item) => item.name === name)) continue;
    const equipped = await equipItem(ctx, name);
    if (equipped.success) return name;
  }
  return held;
}

function findTarget(ctx: SkillContext, names: string[], maxDistance: number) {
  const origin = ctx.bot.entity?.position;
  if (!origin) return undefined;
  const wanted = new Set(names.map(entityKey));
  const matches = Object.values(ctx.bot.entities).filter((entity) => {
    if (!entity.position || entity === ctx.bot.entity) return false;
    if (classifyEntityPresence(ctx.bot.entities, entity) !== "PRESENT") return false;
    const key = entityKey(entity.name);
    if (wanted.size > 0 && !wanted.has(key)) return false;
    return origin.distanceTo(entity.position) <= maxDistance;
  });
  matches.sort((a, b) => origin.distanceTo(a.position) - origin.distanceTo(b.position));
  return matches[0];
}

export async function attackHostile(
  ctx: SkillContext,
  names: string[] = ["zombie", "skeleton", "spider", "husk", "stray", "drowned"],
  options: { collect?: boolean; timeoutMs?: number } = {},
): Promise<
  ActionResult<{
    target: string;
    weapon?: string;
    hits: number;
    healthBefore: number;
    healthAfter: number;
    killed: boolean;
  }>
> {
  const started = Date.now();
  const allowed = names.filter((name) => isAttackAllowed(name, "hostile"));
  if (allowed.length === 0) {
    return fail("INVALID_ARGUMENT", "No permitted hostile types", Date.now() - started, false);
  }
  const target = findTarget(ctx, allowed, 24);
  if (!target?.position) {
    return fail("ENTITY_NOT_FOUND", `No ${allowed.join("/")} nearby`, Date.now() - started, true);
  }
  if (entityKey(target.name) === "creeper") {
    return fail("INVALID_ARGUMENT", "Creeper is flee-only unless a later intent permits combat", Date.now() - started, false);
  }
  const healthBefore = ctx.bot.health ?? 20;
  const weapon = await equipWeapon(ctx);
  const meleeRange = entityKey(target.name) === "skeleton" ? 2.6 : 3.2;
  let hits = 0;
  ctx.body.trackEntity(target, "combat");
  const deadline = Date.now() + (options.timeoutMs ?? ctx.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    if (ctx.signal?.aborted) {
      ctx.body.clearTrackedEntity("CANCELLED");
      return fail("CANCELLED", "attackHostile interrupted", Date.now() - started, true);
    }
    const live = ctx.bot.entities[target.id];
    const presence = classifyEntityPresence(ctx.bot.entities, live ?? target);
    if (presence !== "PRESENT") {
      if (presence === "TARGET_DEAD") break;
      ctx.body.clearTrackedEntity(presence);
      return fail(presence, entityGoneMessage(presence, target.name), Date.now() - started, true, { hits, weapon });
    }
    if (!live) {
      ctx.body.clearTrackedEntity("ENTITY_REMOVED");
      return fail("ENTITY_REMOVED", entityGoneMessage("ENTITY_REMOVED", target.name), Date.now() - started, true, { hits, weapon });
    }
    const pos = live.position;
    if (!pos) {
      ctx.body.clearTrackedEntity("ENTITY_REMOVED");
      return fail("ENTITY_REMOVED", entityGoneMessage("ENTITY_REMOVED", target.name), Date.now() - started, true);
    }
    const here = ctx.bot.entity?.position;
    const dist = here ? here.distanceTo(pos) : 99;
    if (dist > meleeRange) {
      const moved = await moveTo(ctx, { x: pos.x, y: pos.y, z: pos.z }, meleeRange);
      const afterMove = classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target);
      if (afterMove !== "PRESENT") {
        if (afterMove === "TARGET_DEAD") break;
        ctx.body.clearTrackedEntity(afterMove);
        return fail(afterMove, entityGoneMessage(afterMove, target.name), Date.now() - started, true);
      }
      if (!moved.success && dist > 6) {
        ctx.body.clearTrackedEntity();
        return fail("TARGET_UNREACHABLE", moved.error, Date.now() - started, true);
      }
    }
    try {
      await ctx.bot.lookAt(pos.offset(0, 1, 0), true);
      ctx.bot.attack(live);
      hits += 1;
    } catch (error) {
      const gone = classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target);
      if (gone !== "PRESENT") {
        if (gone === "TARGET_DEAD") break;
        ctx.body.clearTrackedEntity(gone);
        return fail(gone, entityGoneMessage(gone, target.name), Date.now() - started, true);
      }
      ctx.body.clearTrackedEntity();
      return fail("ATTACK_FAILED", error instanceof Error ? error.message : String(error), Date.now() - started, true);
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const still = ctx.bot.entities[target.id];
  const endPresence = classifyEntityPresence(ctx.bot.entities, still ?? target);
  const killed = endPresence !== "PRESENT";
  if (!killed) {
    ctx.body.clearTrackedEntity("ENTITY_ESCAPED");
    return fail("ENTITY_ESCAPED", `${target.name ?? "hostile"} still present after combat`, Date.now() - started, true, {
      hits,
      weapon,
    });
  }
  ctx.body.clearTrackedEntity(endPresence === "TARGET_DEAD" ? "TARGET_DEAD" : "ENTITY_REMOVED");
  if (options.collect !== false) {
    await pickupDroppedItem(ctx, undefined, 8);
  }
  return ok(
    {
      target: entityKey(target.name) || "hostile",
      weapon,
      hits,
      healthBefore,
      healthAfter: ctx.bot.health ?? healthBefore,
      killed: true,
    },
    Date.now() - started,
  );
}

export async function fleeCreeper(ctx: SkillContext): Promise<ActionResult<{ distanceBefore: number; distanceAfter: number }>> {
  const started = Date.now();
  const origin = ctx.bot.entity?.position;
  if (!origin) return fail("NOT_CONNECTED", "Not spawned", Date.now() - started);
  const creeper = findTarget(ctx, ["creeper"], 16);
  if (!creeper?.position) {
    return fail("ENTITY_NOT_FOUND", "No creeper nearby", Date.now() - started, true);
  }
  const before = origin.distanceTo(creeper.position);
  const fled = await flee(ctx, { x: creeper.position.x, y: creeper.position.y, z: creeper.position.z }, 14);
  let afterPos = ctx.bot.entity?.position ?? origin;
  let live = ctx.bot.entities[creeper.id];
  let after = live?.position ? afterPos.distanceTo(live.position) : afterPos.distanceTo(creeper.position);
  let moved = Math.hypot(afterPos.x - origin.x, afterPos.z - origin.z);
  if (!fled.success || moved < 2 || after <= before) {
    const dx = origin.x - creeper.position.x;
    const dz = origin.z - creeper.position.z;
    try {
      await ctx.bot.look(Math.atan2(-dx, dz), 0, true);
    } catch {
      // facing away is best-effort
    }
    ctx.bot.setControlState("forward", true);
    ctx.bot.setControlState("sprint", true);
    ctx.bot.setControlState("jump", true);
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    ctx.bot.clearControlStates();
    afterPos = ctx.bot.entity?.position ?? origin;
    live = ctx.bot.entities[creeper.id];
    after = live?.position ? afterPos.distanceTo(live.position) : afterPos.distanceTo(creeper.position);
    moved = Math.hypot(afterPos.x - origin.x, afterPos.z - origin.z);
  }
  if (moved < 2 || after <= before) {
    return fail("FLEE_FAILED", `creeper distance ${before.toFixed(1)} -> ${after.toFixed(1)} moved=${moved.toFixed(1)}`, Date.now() - started, true);
  }
  return ok({ distanceBefore: before, distanceAfter: after }, Date.now() - started);
}

/** Food drops attributed to a successful hunt. Leather/wool/feathers are not food acquisition. */
export const HUNT_FOOD_DROPS: Record<"cow" | "pig" | "chicken" | "sheep", readonly string[]> = {
  cow: ["beef"],
  pig: ["porkchop"],
  chicken: ["chicken"],
  sheep: ["mutton"],
};

function huntActionCurrent(ctx: SkillContext): boolean {
  return !ctx.signal?.aborted && ctx.isActionCurrent?.() !== false;
}

export async function huntAnimal(
  ctx: SkillContext,
  type: "cow" | "pig" | "chicken" | "sheep",
): Promise<ActionResult<{ target: string; collected: number; killed: boolean }>> {
  const started = Date.now();
  if (!huntActionCurrent(ctx)) {
    return cancelledResult(started, "hunt cancelled; action is no longer current");
  }
  if (!isAttackAllowed(type, "animal")) {
    return fail("INVALID_ARGUMENT", `${type} is not a huntable animal`, Date.now() - started, false);
  }
  const target = findTarget(ctx, [type], 24);
  if (!target?.position) {
    return fail("ENTITY_NOT_FOUND", `No ${type} nearby`, Date.now() - started, true);
  }
  // Production Mineflayer/Paper does not expose prey→drop provenance on the vanilla protocol.
  // Refuse before equipping, tracking, movement, or attack so unsupported bodies never kill prey in vain.
  if (typeof ctx.body.collectHuntDrop !== "function") {
    return fail(
      "COMMAND_UNAVAILABLE",
      "Attributed hunt drops require body.collectHuntDrop; refusing before attack",
      Date.now() - started,
      false,
    );
  }
  const item = HUNT_FOOD_DROPS[type][0]!;
  const beforeFood = countItem(ctx, item);
  let attacked = false;
  let previousEntityIds: Set<number> | undefined;
  await equipWeapon(ctx);
  ctx.body.trackEntity(target, "hunt");
  const deadline = Date.now() + (ctx.timeoutMs ?? 16_000);
  while (Date.now() < deadline) {
    const live = ctx.bot.entities[target.id];
    const presence = classifyEntityPresence(ctx.bot.entities, live ?? target);
    if (presence !== "PRESENT") break;
    if (!huntActionCurrent(ctx)) {
      ctx.body.clearTrackedEntity();
      return cancelledResult(started, "hunt cancelled");
    }
    if (!live) break;
    const pos = live.position;
    if (!pos) break;
    const here = ctx.bot.entity?.position;
    if (here && here.distanceTo(pos) > 3) {
      await moveTo(ctx, { x: pos.x, y: pos.y, z: pos.z }, 2.4);
      if (classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target) !== "PRESENT") break;
      if (!huntActionCurrent(ctx)) {
        ctx.body.clearTrackedEntity();
        return cancelledResult(started, "hunt cancelled");
      }
    }
    try {
      await ctx.bot.lookAt(pos.offset(0, 0.6, 0), true);
      previousEntityIds ??= new Set(Object.keys(ctx.bot.entities).map(Number));
      if (!huntActionCurrent(ctx)) {
        ctx.body.clearTrackedEntity();
        return cancelledResult(started, "hunt cancelled before the next attack");
      }
      ctx.bot.attack(live);
      attacked = true;
    } catch (error) {
      const gone = classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target);
      if (gone !== "PRESENT") break;
      ctx.body.clearTrackedEntity();
      return fail("ATTACK_FAILED", error instanceof Error ? error.message : String(error), Date.now() - started, true);
    }
    await waitForSignal(ctx.signal, 400);
  }
  if (!huntActionCurrent(ctx)) {
    ctx.body.clearTrackedEntity();
    return cancelledResult(started, "hunt cancelled after attack");
  }
  const endPresence = classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target);
  const killed = endPresence !== "PRESENT";
  if (!killed) {
    ctx.body.clearTrackedEntity("ENTITY_ESCAPED");
    return fail("ENTITY_ESCAPED", `${type} still present`, Date.now() - started, true);
  }
  ctx.body.clearTrackedEntity(endPresence === "TARGET_DEAD" ? "TARGET_DEAD" : "ENTITY_REMOVED");
  if (!huntActionCurrent(ctx)) {
    return cancelledResult(started, "hunt cancelled before collecting drops");
  }
  if (!attacked || !previousEntityIds) {
    return fail("FOOD_NOT_ACQUIRED", "No verified drop provenance for this hunt", Date.now() - started, true);
  }
  const observed = await ctx.body.collectHuntDrop({ preyId: target.id, item, previousEntityIds, signal: ctx.signal, isActionCurrent: () => huntActionCurrent(ctx) });
  if (!huntActionCurrent(ctx)) {
    return cancelledResult(started, "hunt cancelled while collecting the attributed drop");
  }
  const collected = Math.min(observed, countItem(ctx, item) - beforeFood);
  if (!Number.isSafeInteger(collected) || collected <= 0) {
    return fail("FOOD_NOT_ACQUIRED", "No attributed food drop entered inventory", Date.now() - started, true);
  }
  return ok({ target: type, collected, killed: true }, Date.now() - started);
}
