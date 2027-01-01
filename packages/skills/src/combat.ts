import {
  fail,
  ok,
  HOSTILE_MOB_NAMES,
  classifyEntityPresence,
  entityGoneMessage,
  type ActionResult,
  type Vec3,
} from "@civ/shared";
import type { SkillContext } from "./context.js";
import { floorCell } from "./fish.js";
import { hasLineOfSight } from "./mine.js";
import { botWorldGetter, inWater } from "./gather.js";
import { flee, moveTo } from "./movement.js";
import { pickupDroppedItem } from "./inventory-service.js";
import { equipItem, unequip } from "./inventory-service.js";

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

/** Swings a second in Java Edition; a bare hand, and what is no weapon, can swing four times. */
function swingsPerSecond(held: string | undefined): number {
  if (held?.endsWith("_sword")) return 1.6;
  if (held?.endsWith("_pickaxe")) return 1.2;
  if (held?.endsWith("_shovel")) return 1;
  if (held?.endsWith("_axe"))
    return /^(wooden|stone)_/.test(held) ? 0.8 : held.startsWith("iron_") ? 0.9 : 1;
  return 4;
}

/**
 * How long to wait after a blow. A blow struck before the weapon has recharged does only part of its damage, and a mob
 * takes nothing from a second blow within half a second, hence at least eleven ticks.
 */
function swingWaitMs(held: string | undefined): number {
  return 50 * Math.max(11, Math.ceil(20 / swingsPerSecond(held)));
}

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

const ANIMALS = new Set([
  "cow",
  "pig",
  "chicken",
  "sheep",
  "horse",
  "donkey",
  "llama",
  "goat",
  "rabbit",
  "mooshroom",
]);

export function entityKey(name: string | undefined): string {
  return (name ?? "").toLowerCase().replace(/^minecraft:/, "");
}

export function isAttackAllowed(name: string | undefined, kind: "hostile" | "animal"): boolean {
  const key = entityKey(name);
  if (!key) return false;
  if (FORBIDDEN.has(key)) return false;
  if (["atlas", "maya", "theo", "ava", "kai", "mechprobe", "mechprobeb"].includes(key))
    return false;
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

function findTarget(ctx: SkillContext, names: string[], maxDistance: number, entityId?: number) {
  const origin = ctx.bot.entity?.position;
  if (!origin) return undefined;
  const wanted = new Set(names.map(entityKey));
  const matches = Object.values(ctx.bot.entities).filter((entity) => {
    if (!entity.position || entity === ctx.bot.entity) return false;
    if (entityId !== undefined && entity.id !== entityId) return false;
    if (classifyEntityPresence(ctx.bot.entities, entity) !== "PRESENT") return false;
    const key = entityKey(entity.name);
    if (wanted.size > 0 && !wanted.has(key)) return false;
    return origin.distanceTo(entity.position) <= maxDistance;
  });
  matches.sort((a, b) => origin.distanceTo(a.position) - origin.distanceTo(b.position));
  return matches[0];
}

/** The bodies, not their numbers: a server can give a number out again. */
const deathsByBot = new WeakMap<object, WeakSet<object>>();

/**
 * The server says when a mob dies. Mineflayer marks one that merely despawned or went out of view as invalid too, so
 * without this the two look the same. A bot that reports no events cannot tell, and its missing mobs count as dead.
 * A death stays known after the fight: one sweep can kill two, and the second body still lies there for a moment.
 */
function watchForDeath(ctx: SkillContext, entityId: number): () => boolean {
  const { bot } = ctx;
  if (typeof (bot as Partial<typeof bot>).on !== "function") return () => true;
  const deaths = deathsByBot.get(bot) ?? new WeakSet<object>();
  if (!deathsByBot.has(bot)) {
    deathsByBot.set(bot, deaths);
    bot.on("entityDead", (entity: object) => {
      deaths.add(entity);
    });
  }
  const target = bot.entities[entityId];
  return () => target !== undefined && (deaths.has(target) || (target.health ?? 1) <= 0);
}

export async function attackHostile(
  ctx: SkillContext,
  names: string[] = ["zombie", "skeleton", "spider", "husk", "stray", "drowned"],
  options: {
    collect?: boolean;
    timeoutMs?: number;
    stopAtHealth?: number;
    /** Only this mob, not the nearest of its kind. */
    entityId?: number;
    /** Give up when the mob goes into water, instead of walking in after it. */
    stayDry?: boolean;
  } = {},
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
  const target = findTarget(ctx, allowed, 24, options.entityId);
  if (!target?.position) {
    return fail("ENTITY_NOT_FOUND", `No ${allowed.join("/")} nearby`, Date.now() - started, true);
  }
  if (entityKey(target.name) === "creeper") {
    return fail(
      "INVALID_ARGUMENT",
      "Creeper is flee-only unless a later intent permits combat",
      Date.now() - started,
      false,
    );
  }
  const healthBefore = ctx.bot.health ?? 20;
  const tooHurt = () =>
    options.stopAtHealth !== undefined && (ctx.bot.health ?? 20) <= options.stopAtHealth;
  const lowHealth = () =>
    fail(
      "ATTACK_FAILED",
      `Health ${ctx.bot.health} is too low to attack`,
      Date.now() - started,
      true,
    );
  if (tooHurt()) return lowHealth();
  const weapon = await equipWeapon(ctx);
  const meleeRange = entityKey(target.name) === "skeleton" ? 2.6 : 3.2;
  let hits = 0;
  const died = watchForDeath(ctx, target.id);
  ctx.body.trackEntity(target, "combat");
  const deadline = Date.now() + (options.timeoutMs ?? ctx.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    if (tooHurt()) {
      ctx.body.clearTrackedEntity();
      return lowHealth();
    }
    if (ctx.signal?.aborted) {
      ctx.body.clearTrackedEntity("CANCELLED");
      return fail("CANCELLED", "attackHostile interrupted", Date.now() - started, true);
    }
    const live = ctx.bot.entities[target.id];
    const presence = classifyEntityPresence(ctx.bot.entities, live ?? target);
    if (presence !== "PRESENT") {
      if (presence === "TARGET_DEAD") break;
      ctx.body.clearTrackedEntity(presence);
      return fail(presence, entityGoneMessage(presence, target.name), Date.now() - started, true, {
        hits,
        weapon,
      });
    }
    if (!live) {
      ctx.body.clearTrackedEntity("ENTITY_REMOVED");
      return fail(
        "ENTITY_REMOVED",
        entityGoneMessage("ENTITY_REMOVED", target.name),
        Date.now() - started,
        true,
        { hits, weapon },
      );
    }
    const pos = live.position;
    if (!pos) {
      ctx.body.clearTrackedEntity("ENTITY_REMOVED");
      return fail(
        "ENTITY_REMOVED",
        entityGoneMessage("ENTITY_REMOVED", target.name),
        Date.now() - started,
        true,
      );
    }
    const here = ctx.bot.entity?.position;
    const dist = here ? here.distanceTo(pos) : 99;
    if (dist > meleeRange) {
      if (options.stayDry && inWater(floorCell(pos), botWorldGetter(ctx.bot))) {
        ctx.body.clearTrackedEntity();
        return fail("TARGET_UNREACHABLE", "The mob is in water", Date.now() - started, true);
      }
      const moved = await moveTo(ctx, { x: pos.x, y: pos.y, z: pos.z }, meleeRange);
      const afterMove = classifyEntityPresence(
        ctx.bot.entities,
        ctx.bot.entities[target.id] ?? target,
      );
      if (afterMove !== "PRESENT") {
        if (afterMove === "TARGET_DEAD") break;
        ctx.body.clearTrackedEntity(afterMove);
        return fail(
          afterMove,
          entityGoneMessage(afterMove, target.name),
          Date.now() - started,
          true,
        );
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
      return fail(
        "ATTACK_FAILED",
        error instanceof Error ? error.message : String(error),
        Date.now() - started,
        true,
      );
    }
    // Health, a stop and the mob's end are looked at all the while, as a slow weapon takes over a second.
    const ready = Date.now() + swingWaitMs(ctx.bot.heldItem?.name);
    const over = () =>
      Boolean(ctx.signal?.aborted) ||
      tooHurt() ||
      classifyEntityPresence(ctx.bot.entities, ctx.bot.entities[target.id] ?? target) !== "PRESENT";
    for (let left; (left = Math.min(ready, deadline) - Date.now()) > 0 && !over();)
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, left)));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const still = ctx.bot.entities[target.id];
  const endPresence = classifyEntityPresence(ctx.bot.entities, still ?? target);
  const killed = endPresence !== "PRESENT";
  if (!killed) {
    ctx.body.clearTrackedEntity("ENTITY_ESCAPED");
    return fail(
      "ENTITY_ESCAPED",
      `${target.name ?? "hostile"} still present after combat`,
      Date.now() - started,
      true,
      {
        hits,
        weapon,
      },
    );
  }
  if (!died()) {
    ctx.body.clearTrackedEntity("ENTITY_REMOVED");
    return fail(
      "ENTITY_REMOVED",
      entityGoneMessage("ENTITY_REMOVED", target.name),
      Date.now() - started,
      true,
      { hits, weapon },
    );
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

export async function fleeCreeper(
  ctx: SkillContext,
): Promise<ActionResult<{ distanceBefore: number; distanceAfter: number }>> {
  const started = Date.now();
  const origin = ctx.bot.entity?.position;
  if (!origin) return fail("NOT_CONNECTED", "Not spawned", Date.now() - started);
  const creeper = findTarget(ctx, ["creeper"], 16);
  if (!creeper?.position) {
    return fail("ENTITY_NOT_FOUND", "No creeper nearby", Date.now() - started, true);
  }
  const before = origin.distanceTo(creeper.position);
  const fled = await flee(
    ctx,
    { x: creeper.position.x, y: creeper.position.y, z: creeper.position.z },
    14,
  );
  let afterPos = ctx.bot.entity?.position ?? origin;
  let live = ctx.bot.entities[creeper.id];
  let after = live?.position
    ? afterPos.distanceTo(live.position)
    : afterPos.distanceTo(creeper.position);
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
    after = live?.position
      ? afterPos.distanceTo(live.position)
      : afterPos.distanceTo(creeper.position);
    moved = Math.hypot(afterPos.x - origin.x, afterPos.z - origin.z);
  }
  if (moved < 2 || after <= before) {
    return fail(
      "FLEE_FAILED",
      `creeper distance ${before.toFixed(1)} -> ${after.toFixed(1)} moved=${moved.toFixed(1)}`,
      Date.now() - started,
      true,
    );
  }
  return ok({ distanceBefore: before, distanceAfter: after }, Date.now() - started);
}

/** Where `baby` sits in the entity metadata of food animals (minecraft-data, 1.20.4 to 1.21.11). */
const BABY_METADATA_INDEX = 16;

/** Where an entity's custom name sits in its metadata. Nothing is there without one. */
const NAME_METADATA_INDEX = 2;

/** Whether someone gave this animal a name tag. Such an animal is never killed. */
export function hasNameTag(ctx: SkillContext, entityId: number): boolean {
  const entity = ctx.bot.entities?.[entityId] as { metadata?: unknown[] } | undefined;
  return (entity?.metadata?.[NAME_METADATA_INDEX] ?? undefined) !== undefined;
}

/** Whether an animal may be hunted and is worth it: no name tag, grown (a young one drops nothing), not in water. */
export function isHuntable(ctx: SkillContext, entityId: number): boolean {
  const entity = ctx.bot.entities?.[entityId];
  if (!entity?.position) return true;
  if (hasNameTag(ctx, entityId)) return false;
  const metadata = (entity as { metadata?: unknown[] }).metadata;
  if (metadata?.[BABY_METADATA_INDEX] === true) return false;
  return !inWater(floorCell(entity.position), botWorldGetter(ctx.bot));
}

/**
 * A sword's sweep hurts whatever stands within one block of its target's body. Between the middles of two large animals
 * that is about 2.4 blocks; the rest is for how far one may have walked since the server last said where it is.
 */
const SWEEP_REACH = 3;

/** Whether a sword swung at this entity could hurt something with a name tag beside it. */
function namedInSweep(ctx: SkillContext, target: { id: number; position: Vec3 }): boolean {
  return Object.values(ctx.bot.entities).some((other) => {
    if (!other?.position || other.id === target.id || !hasNameTag(ctx, other.id)) return false;
    const { x, y, z } = other.position;
    return (
      Math.abs(x - target.position.x) <= SWEEP_REACH &&
      Math.abs(y - target.position.y) <= SWEEP_REACH &&
      Math.abs(z - target.position.z) <= SWEEP_REACH
    );
  });
}

const holdsSword = (ctx: SkillContext) => ctx.bot.heldItem?.name.endsWith("_sword") ?? false;

/**
 * An empty hand, or else something that is no weapon, so that equipWeapon takes the sword again in the next fight.
 * With no free slot, mineflayer empties the hand by throwing away what is in it, so it is not asked to.
 */
async function putSwordAway(ctx: SkillContext): Promise<boolean> {
  const { slots } = ctx.bot.inventory;
  const room = [...slots.slice(9, 45)].some((item) => !item);
  if (room) await unequip(ctx, "hand");
  if (holdsSword(ctx)) {
    const other = ctx.bot.inventory
      .items()
      .find(({ name }) => !name.endsWith("_sword") && !WEAPONS.includes(name));
    if (other) await equipItem(ctx, other.name);
  }
  return !holdsSword(ctx);
}

const HUNT_REACH = 3;
/** From the edge of a pit the eyes are too far from an animal at its bottom: the server ignores those hits. */
const HUNT_DROP = 2;
const HUNT_SWING_MS = 600;

const inHuntReach = (me: Vec3, animal: Vec3) =>
  Math.hypot(me.x - animal.x, me.y - animal.y, me.z - animal.z) <= HUNT_REACH &&
  me.y - animal.y <= HUNT_DROP;

/** Walk up to one food animal and hit it until it is gone, within a time limit. */
export async function huntAnimal(
  ctx: SkillContext,
  entityId: number,
): Promise<ActionResult<{ entityId: number; hits: number }>> {
  const started = Date.now();
  const cancelled = () =>
    fail("CANCELLED", "Hunt cancelled", Date.now() - started, false, { workComplete: false });
  if (ctx.signal?.aborted) return cancelled();
  if (!ctx.bot.entity?.position) {
    return fail("NOT_CONNECTED", "Not spawned", Date.now() - started);
  }
  const target = ctx.bot.entities[entityId];
  if (!target?.position) {
    return fail("ENTITY_REMOVED", "The animal is no longer there", Date.now() - started, true);
  }
  if (!isAttackAllowed(target.name, "animal")) {
    return fail("INVALID_ARGUMENT", "Not a permitted animal", Date.now() - started, false);
  }
  const named = () =>
    fail("TARGET_UNREACHABLE", "This animal has a name tag", Date.now() - started, true);
  if (hasNameTag(ctx, entityId)) return named();
  if (!isHuntable(ctx, entityId)) {
    return fail("TARGET_UNREACHABLE", "Young or swimming animal", Date.now() - started, true);
  }
  await equipWeapon(ctx);
  const getBlock = botWorldGetter(ctx.bot);
  const deadline = started + Math.min(ctx.timeoutMs ?? 20_000, 20_000);
  let hits = 0;
  let failedMoves = 0;
  let outcome: "ENTITY_ESCAPED" | "ENTITY_REMOVED" | "TARGET_DEAD" = "ENTITY_ESCAPED";
  const died = watchForDeath(ctx, entityId);
  ctx.body.trackEntity(target, "combat");
  try {
    while (Date.now() < deadline) {
      if (ctx.signal?.aborted) return cancelled();
      const live = ctx.bot.entities[entityId];
      if (!live?.position || classifyEntityPresence(ctx.bot.entities, live) !== "PRESENT") {
        if (hits === 0 || !died()) {
          outcome = "ENTITY_REMOVED";
          return fail(
            "ENTITY_REMOVED",
            "The animal is no longer there",
            Date.now() - started,
            true,
          );
        }
        outcome = "TARGET_DEAD";
        // Drops appear a moment after the animal goes.
        await new Promise((resolve) => setTimeout(resolve, HUNT_SWING_MS));
        return ok({ entityId, hits }, Date.now() - started);
      }
      // Never follow an animal into water.
      if (inWater(floorCell(live.position), getBlock)) {
        return fail("TARGET_UNREACHABLE", "The animal is in water", Date.now() - started, true);
      }
      if (!inHuntReach(ctx.bot.entity.position, live.position)) {
        const timeoutMs = Math.max(1, deadline - Date.now());
        const moved = await moveTo({ ...ctx, timeoutMs }, { ...live.position }, 2);
        if (ctx.signal?.aborted) return cancelled();
        if (!inHuntReach(ctx.bot.entity.position, live.position)) {
          failedMoves += 1;
          if (!moved.success && failedMoves >= 3) {
            return fail("TARGET_UNREACHABLE", moved.error, Date.now() - started, true);
          }
          await new Promise((resolve) => setTimeout(resolve, HUNT_SWING_MS));
          continue;
        }
      }
      try {
        await ctx.bot.lookAt(live.position, true);
        if (ctx.signal?.aborted) return cancelled();
        // It may have been given one since the hunt began.
        if (hasNameTag(ctx, entityId)) return named();
        if (holdsSword(ctx) && namedInSweep(ctx, live)) {
          if (await putSwordAway(ctx)) continue;
          return fail(
            "TARGET_UNREACHABLE",
            "An animal with a name tag is too close to it to use a sword",
            Date.now() - started,
            true,
          );
        }
        ctx.bot.attack(live);
        hits += 1;
      } catch (error) {
        return fail(
          "ATTACK_FAILED",
          error instanceof Error ? error.message : String(error),
          Date.now() - started,
          true,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, HUNT_SWING_MS));
    }
    return fail("ENTITY_ESCAPED", "The animal got away", Date.now() - started, true, { hits });
  } finally {
    ctx.body.clearTrackedEntity(ctx.signal?.aborted ? "CANCELLED" : outcome);
  }
}

const CITIZEN_SIGHT = 24;
const CITIZEN_FIGHT_MS = 15_000;
/** A citizen that chose to fight stops when its own health is critical, as with the flee reflex. */
const CRITICAL_HEALTH = 6;

/**
 * One bounded fight with one named citizen's present body, only while it can be seen. The caller must have established that
 * the name belongs to another citizen and that the acting citizen chose this: nothing else may target a player.
 * Success needs the server's own report that the target was hurt or died; swinging is not evidence.
 */
export async function attackCitizen(
  ctx: SkillContext,
  username: string,
  options: { timeoutMs?: number } = {},
): Promise<ActionResult<{ target: string; hits: number; hurt: number; killed: boolean }>> {
  const started = Date.now();
  const bot = ctx.bot;
  const lowHealth = () => (bot.health ?? 20) <= CRITICAL_HEALTH;
  const tooHurt = () =>
    fail("ATTACK_FAILED", `Health ${bot.health} is too low to attack`, Date.now() - started, true);
  if (lowHealth()) return tooHurt();
  const bound: { body?: unknown } = {};
  const visible = () => {
    const entity = bot.players[username]?.entity;
    if (bound.body && entity !== bound.body) return undefined;
    const origin = bot.entity?.position;
    if (!entity?.position || !origin) return undefined;
    if (classifyEntityPresence(bot.entities, entity) !== "PRESENT") return undefined;
    if (origin.distanceTo(entity.position) > CITIZEN_SIGHT) return undefined;
    const seen = hasLineOfSight(
      origin.offset(0, 1.6, 0),
      entity.position.offset(0, 1, 0),
      botWorldGetter(bot),
      CITIZEN_SIGHT * 2,
    );
    return seen ? entity : undefined;
  };
  const first = visible();
  bound.body = first;
  if (!first) {
    return fail("ENTITY_NOT_FOUND", `You cannot see ${username}`, Date.now() - started, true);
  }
  let hits = 0;
  let hurt = 0;
  let killed = false;
  // The server keeps a player's entity id across respawn, so the body ending is what ends the fight.
  let gone = false;
  const onGone = (entity: { id: number }) => {
    if (entity.id === first.id) gone = true;
  };
  const onHurt = (entity: { id: number }) => {
    if (entity.id === first.id && hits > 0) hurt += 1;
  };
  const onDead = (entity: { id: number }) => {
    if (entity.id !== first.id) return;
    gone = true;
    if (hits > 0) killed = true;
  };
  bot.on("entityHurt", onHurt);
  bot.on("entityDead", onDead);
  bot.on("entityGone", onGone);
  ctx.body.trackEntity(first, "combat");
  try {
    await equipWeapon(ctx);
    const deadline = started + (options.timeoutMs ?? CITIZEN_FIGHT_MS);
    let failedMoves = 0;
    while (Date.now() < deadline && !gone) {
      if (ctx.signal?.aborted)
        return fail("CANCELLED", "Attack interrupted", Date.now() - started, false);
      if (lowHealth()) break;
      const target = visible();
      if (!target) break;
      if (bot.entity.position.distanceTo(target.position) > HUNT_REACH) {
        const timeoutMs = Math.max(1, deadline - Date.now());
        const moved = await moveTo({ ...ctx, timeoutMs }, { ...target.position }, 2);
        if (bot.entity.position.distanceTo(target.position) > HUNT_REACH) {
          failedMoves += 1;
          if (!moved.success && failedMoves >= 3) break;
          await new Promise((resolve) => setTimeout(resolve, HUNT_SWING_MS));
          continue;
        }
      }
      try {
        await bot.lookAt(target.position.offset(0, 1, 0), true);
        if (ctx.signal?.aborted) continue;
        if (gone || visible() !== target) break;
        // Counted first: the server's answer can arrive during the swing.
        hits += 1;
        bot.attack(target);
      } catch (error) {
        return fail(
          "ATTACK_FAILED",
          error instanceof Error ? error.message : String(error),
          Date.now() - started,
          true,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, HUNT_SWING_MS));
    }
    if (hurt > 0 || killed)
      return ok({ target: username, hits, hurt, killed }, Date.now() - started);
    if (hits === 0 && lowHealth()) return tooHurt();
    return hits > 0
      ? fail("VERIFY_FAILED", `${username} was not observed to be hurt`, Date.now() - started, true)
      : fail("TARGET_UNREACHABLE", `Could not get to ${username}`, Date.now() - started, true);
  } finally {
    bot.removeListener("entityHurt", onHurt);
    bot.removeListener("entityDead", onDead);
    bot.removeListener("entityGone", onGone);
    ctx.body.clearTrackedEntity(ctx.signal?.aborted ? "CANCELLED" : undefined);
  }
}
