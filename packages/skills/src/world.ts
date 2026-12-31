import {
  fail,
  ok,
  createEvent,
  classifyEntityPresence,
  entityGoneMessage,
  type ActionResult,
  type Vec3,
} from "@civ/shared";
import { isVerifiedStanding, navigationBackend, stepToStandingCell } from "@civ/minecraft-adapter";
import { minecraftKnowledge, refuseAccidentalPropertyReplace } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { claimPlaced, watchPlacement } from "./placed-by-us.js";
import { findBlock } from "./observe.js";
import { lookAtPosition } from "./look.js";
import {
  evaluateFunctionalPlacement,
  isFunctionalItem,
  worldGetterFromBot,
  type PlacementIntent,
} from "./placement.js";

const BED_NAMES = [
  "white_bed",
  "red_bed",
  "blue_bed",
  "yellow_bed",
  "black_bed",
  "brown_bed",
  "green_bed",
  "light_gray_bed",
  "gray_bed",
  "cyan_bed",
  "orange_bed",
  "lime_bed",
  "pink_bed",
  "purple_bed",
  "magenta_bed",
  "light_blue_bed",
];

function isBedBlock(block: { name: string } | null | undefined): boolean {
  return Boolean(block?.name.endsWith("_bed"));
}

/** Vanilla skips the night only after sleepers have lain in bed for 100 ticks. */
const IN_BED_MS = 6_000;

/** Stay in bed until the server wakes the citizen, the time limit passes, or the rest is cancelled. */
async function waitInBed(bot: SkillContext["bot"], signal?: AbortSignal): Promise<void> {
  if (!bot.isSleeping || signal?.aborted || typeof bot.once !== "function") return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      bot.removeListener("wake", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, IN_BED_MS);
    bot.once("wake", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Mineflayer waits 3 s for the server to lay the citizen down; a slow one takes longer. */
const LATE_SLEEP_MS = 5_000;
/** The server shows a bed as occupied and who lies in it in the same tick: longer than this, it is someone else. */
const OCCUPANT_KNOWN_MS = 1_000;
const GET_UP_MS = 5_000;

const getUpWhenLate = new WeakMap<object, () => void>();

/** Poll until the bot is (or is no longer) in bed. False when that did not happen in time. */
async function bedState(
  bot: SkillContext["bot"],
  asleep: boolean,
  ms: number,
  signal?: AbortSignal,
  hopeless: () => boolean = () => false,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Boolean(bot.isSleeping) !== asleep) {
    if (Date.now() >= deadline || signal?.aborted || hopeless()) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** Lie down. When the attempt is given up, a late answer must not leave the citizen lying in bed. */
async function lieDown(
  bot: SkillContext["bot"],
  bed: Parameters<SkillContext["bot"]["sleep"]>[0],
  signal?: AbortSignal,
): Promise<void> {
  getUpWhenLate.get(bot)?.();
  try {
    await bot.sleep(bed);
  } catch (error) {
    const unanswered = error instanceof Error && error.message === "bot is not sleeping";
    if (!unanswered || typeof bot.once !== "function") throw error;
    let occupiedSince: number | undefined;
    const taken = () => {
      const occupied = bot.blockAt(bed.position)?.getProperties?.().occupied;
      occupiedSince = String(occupied) === "true" ? (occupiedSince ?? Date.now()) : undefined;
      return occupiedSince !== undefined && Date.now() - occupiedSince >= OCCUPANT_KNOWN_MS;
    };
    if (await bedState(bot, true, LATE_SLEEP_MS, signal, taken)) return;
    const getUp = () => {
      forget();
      bot.wake().catch(() => undefined);
    };
    const timer = setTimeout(() => forget(), 60_000);
    timer.unref?.();
    const forget = () => {
      clearTimeout(timer);
      bot.removeListener("sleep", getUp);
      getUpWhenLate.delete(bot);
    };
    getUpWhenLate.set(bot, forget);
    bot.once("sleep", getUp);
    if (taken()) throw new Error("the bed is occupied");
    throw error;
  }
}

/** A bed explodes when used in the Nether or the End, so it is neither used nor put down there, or where that is not known. */
function refuseBedHere(bot: SkillContext["bot"]) {
  if (bot.game?.dimension?.replace(/^minecraft:/, "") === "overworld") return undefined;
  return fail("INVALID_ARGUMENT", "A bed would explode outside the Overworld", 0, false);
}

export async function sleep(
  ctx: SkillContext,
  preferred?: Vec3,
): Promise<ActionResult<{ rested: boolean; designated: boolean; position: Vec3; name: string }>> {
  const started = Date.now();
  const bot = ctx.bot;
  const unsafe = refuseBedHere(bot);
  if (unsafe) return unsafe;
  const knowledge = minecraftKnowledge();
  const hostiles = ctx.body.nearbyEntities(8).some((entity) => entity.hostile);
  const designated = Boolean(preferred);
  let target: { name: string; position: Vec3 } | undefined;
  if (preferred) {
    const cell = {
      x: Math.floor(preferred.x),
      y: Math.floor(preferred.y),
      z: Math.floor(preferred.z),
    };
    const preferredBlock = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
    if (!preferredBlock || !isBedBlock(preferredBlock)) {
      return fail(
        "BED_MISSING",
        "Designated home bed is missing or is not a bed; ownership was not reassigned",
        Date.now() - started,
        true,
        { designated: true, position: cell },
      );
    }
    target = { name: preferredBlock.name, position: cell };
  } else {
    const found = await findBlock(ctx, BED_NAMES, 32);
    if (!found.success) {
      return fail("BED_MISSING", "No bed nearby", Date.now() - started, true, {
        designated: false,
      });
    }
    target = found.data;
  }
  const facts = knowledge.sleepFacts({
    timeOfDay: bot.time.timeOfDay,
    thundering: Boolean((bot as { thunderState?: number }).thunderState),
    raining: Boolean(bot.isRaining),
    bedPresent: true,
    bedReachable: true,
    hostilesNearby: hostiles,
  });
  if (!facts.validSleepTime) {
    return fail(
      "NOT_SLEEP_TIME",
      facts.reasons.join(" ") || "It is not night enough to sleep",
      Date.now() - started,
      true,
      {
        designated,
        position: target.position,
      },
    );
  }
  if (hostiles) {
    return fail("HOSTILE_NEARBY", "Hostiles are too close to sleep", Date.now() - started, true);
  }
  const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, target.position, {
    timeoutMs: ctx.timeoutMs ?? 12_000,
    signal: ctx.signal,
  });
  if (!move.success) {
    return fail("BED_UNREACHABLE", move.error, Date.now() - started, true, {
      designated,
      position: target.position,
    });
  }
  // Vanilla sleep is ~3 blocks. Eye-reach 4.5 can "arrive" on the stoop while bot.sleep still says too far.
  const reach = bot.entity?.position;
  const bedCenter = {
    x: target.position.x + 0.5,
    y: target.position.y,
    z: target.position.z + 0.5,
  };
  if (reach && Math.hypot(reach.x - bedCenter.x, reach.z - bedCenter.z) > 2.6) {
    const closer = await navigationBackend().navigateToPosition(ctx.bot, bedCenter, {
      range: 1.2,
      timeoutMs: Math.min(ctx.timeoutMs ?? 12_000, 10_000),
      signal: ctx.signal,
      recover: true,
    });
    if (!closer.success) {
      const still = bot.entity?.position;
      const xz = still ? Math.hypot(still.x - bedCenter.x, still.z - bedCenter.z) : 99;
      if (xz > 2.9) {
        return fail("BED_UNREACHABLE", closer.error, Date.now() - started, true, {
          designated,
          position: target.position,
        });
      }
    }
  }
  const here = bot.entity?.position;
  if (here) {
    const onBed =
      Math.floor(here.x) === Math.floor(target.position.x) &&
      Math.floor(here.z) === Math.floor(target.position.z);
    if (onBed) {
      const step = {
        x: target.position.x + 1,
        y: target.position.y,
        z: target.position.z,
      };
      await navigationBackend().navigateToPosition(ctx.bot, step, {
        range: 1.2,
        timeoutMs: 4_000,
        signal: ctx.signal,
      });
    }
  }
  const bed = bot.blockAt(new Vec3Class(target.position.x, target.position.y, target.position.z));
  if (!bed || !isBedBlock(bed)) {
    return fail(
      designated ? "BED_MISSING" : "BED_MISSING",
      designated ? "Designated home bed vanished; ownership was not reassigned" : "Bed vanished",
      Date.now() - started,
      true,
      { designated, position: target.position },
    );
  }
  await lookAtPosition(ctx, target.position);
  if (ctx.signal?.aborted)
    return fail("CANCELLED", "Sleep cancelled before using the bed", Date.now() - started, false);
  if (ctx.authorizeBed && !ctx.authorizeBed(target.position))
    return fail("ACCESS_DENIED", "Bed access is no longer authorized", Date.now() - started, false);
  try {
    await lieDown(bot, bed, ctx.signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();
    if (lower.includes("occupied")) {
      return fail("BED_OCCUPIED", message, Date.now() - started, true);
    }
    if (lower.includes("night") || lower.includes("thunder") || lower.includes("day")) {
      return fail("NOT_SLEEP_TIME", message, Date.now() - started, true);
    }
    if (lower.includes("monster") || lower.includes("hostile")) {
      return fail("HOSTILE_NEARBY", message, Date.now() - started, true);
    }
    if (
      lower.includes("not sleeping") ||
      lower.includes("too far") ||
      lower.includes("can't sleep") ||
      lower.includes("cannot sleep")
    ) {
      return fail("INTERACTION_FAILED", message, Date.now() - started, true);
    }
    return fail("SLEEP_FAILED", message, Date.now() - started, true);
  }
  if (!bot.isSleeping) {
    return fail(
      "INTERACTION_FAILED",
      "Mineflayer sleep returned but bot is not sleeping",
      Date.now() - started,
      true,
    );
  }
  await waitInBed(bot, ctx.signal);
  try {
    await bot.wake();
  } catch {
    // already awake is fine
  }
  if (!(await bedState(bot, false, GET_UP_MS)))
    return fail(
      "INTERACTION_FAILED",
      "Still in bed: the server has not let the citizen get up",
      Date.now() - started,
      true,
      { designated, position: target.position },
    );
  if (ctx.signal?.aborted) {
    return fail("CANCELLED", "Got out of bed: rest cancelled", Date.now() - started, false);
  }
  return ok(
    { rested: true, designated, position: target.position, name: bed.name },
    Date.now() - started,
  );
}

export async function attack(
  ctx: SkillContext,
  entityId?: number,
): Promise<ActionResult<{ entityId: number }>> {
  const started = Date.now();
  if (ctx.signal?.aborted)
    return fail("CANCELLED", "Attack cancelled before targeting", Date.now() - started, false);
  const bot = ctx.bot;
  if (!bot.entity?.position) {
    return fail("NOT_CONNECTED", "Not spawned", Date.now() - started);
  }
  const resolved =
    (entityId !== undefined ? bot.entities[entityId] : undefined) ??
    (() => {
      const hostile = ctx.body.nearbyEntities(8).find((e) => e.hostile);
      return hostile ? bot.entities[hostile.id] : undefined;
    })();
  if (!resolved) {
    if (entityId !== undefined) {
      return fail(
        "ENTITY_REMOVED",
        entityGoneMessage("ENTITY_REMOVED", `id ${entityId}`),
        Date.now() - started,
        true,
      );
    }
    return fail("ENTITY_NOT_FOUND", "No hostile target nearby", Date.now() - started, true);
  }
  const presence = classifyEntityPresence(bot.entities, resolved);
  if (presence !== "PRESENT") {
    return fail(presence, entityGoneMessage(presence, resolved.name), Date.now() - started, true);
  }
  ctx.body.trackEntity(resolved, "combat");
  try {
    await ctx.bot.lookAt(resolved.position);
    if (ctx.signal?.aborted) {
      ctx.body.clearTrackedEntity("CANCELLED");
      return fail("CANCELLED", "Attack cancelled before interaction", Date.now() - started, false);
    }
    ctx.bot.attack(resolved);
  } catch (error) {
    const gone = classifyEntityPresence(bot.entities, bot.entities[resolved.id] ?? resolved);
    if (gone !== "PRESENT") {
      ctx.body.clearTrackedEntity(gone);
      return fail(gone, entityGoneMessage(gone, resolved.name), Date.now() - started, true);
    }
    ctx.body.clearTrackedEntity();
    return fail(
      "ATTACK_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  ctx.body.clearTrackedEntity();
  return ok({ entityId: resolved.id }, Date.now() - started);
}

/** Mineflayer waits 5 s for the answer to a placement; a slow server takes longer. */
const LATE_PLACE_MS = 6_000;
/** A door's upper half and a bed's head are separate block updates. */
const SECOND_HALF_MS = 2_000;

const answersFromServer = (bot: SkillContext["bot"]): boolean =>
  typeof (bot as Partial<typeof bot>).on === "function";

const poll = async (done: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= deadline || signal?.aborted) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
};

/** The server neither placed the block nor refused: it can still appear, so do not place another. */
export class PlacementUnansweredError extends Error {}

/** A click on one of these opens or works it instead of placing what is held. */
const ANSWERS_A_CLICK =
  /^(crafting_table|smoker|barrel|.*chest|.*furnace|.*anvil|.*shulker_box|.*_bed|.*_door|.*_trapdoor|.*_fence_gate|.*_button|lever|enchanting_table|grindstone|loom|cartography_table|stonecutter|smithing_table|hopper|dispenser|dropper|beacon|brewing_stand|crafter|note_block|jukebox)$/;

/** Place against `support`. A block the server confirms late still counts, so that it is known as placed. */
export async function placeAgainst(
  ctx: SkillContext,
  support: Parameters<SkillContext["bot"]["placeBlock"]>[0],
  dest: Vec3Class,
  name: string,
  face: Vec3Class,
): Promise<void> {
  // Its window would stay open, and what is carried is not kept up to date behind an open window.
  if (ANSWERS_A_CLICK.test(support.name))
    throw new Error(`a click on the ${support.name} would open it, not place anything`);
  watchPlacement(ctx.bot, dest, name);
  try {
    await ctx.bot.placeBlock(support, face);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/did not (answer|fire)/.test(message)) throw error;
    const there = () => ctx.bot.blockAt(dest)?.name === name;
    if (!(await poll(there, LATE_PLACE_MS, ctx.signal)))
      throw new PlacementUnansweredError(
        `The server has not answered whether the ${name} was placed`,
      );
  }
}

/** What a door or bed at `dest` still lacks, or undefined when all of `name` stands there. */
async function missingPart(
  bot: SkillContext["bot"],
  dest: Vec3Class,
  name: string,
): Promise<string | undefined> {
  const nameAt = (cell: Vec3Class) => bot.blockAt(cell)?.name?.replace(/^minecraft:/, "");
  const whole = (met: () => boolean) =>
    answersFromServer(bot) ? poll(met, SECOND_HALF_MS) : Promise.resolve(met());
  if (nameAt(dest) !== name) return `No ${name} there`;
  if (name.endsWith("_door")) {
    const upper = dest.offset(0, 1, 0);
    if (!(await whole(() => nameAt(upper) === name)))
      return `Door upper half missing or wrong after place (observed ${nameAt(upper) ?? "null"})`;
  }
  if (name.endsWith("_bed")) {
    // Without block properties we cannot assert facing: fail closed if no second bed cell is nearby.
    const beside = [
      dest.offset(1, 0, 0),
      dest.offset(-1, 0, 0),
      dest.offset(0, 0, 1),
      dest.offset(0, 0, -1),
    ];
    if (!(await whole(() => beside.some((cell) => nameAt(cell) === name))))
      return `Bed multiblock incomplete after place at ${dest.x},${dest.y},${dest.z}`;
  }
  return undefined;
}

const alreadyThere = (name: string) => `${name} was already there; nothing was placed`;

/** Into the middle of a cell nearby. The route finder gives up on the plain step down from a wall. */
export async function goToCell(ctx: SkillContext, cell: Vec3, timeoutMs = 5_000): Promise<void> {
  const { bot, signal } = ctx;
  const { x, y, z } = bot.entity.position;
  const beside = Math.max(Math.abs(cell.x - Math.floor(x)), Math.abs(cell.z - Math.floor(z))) <= 1;
  if (beside && cell.y <= y + 0.01 && y - cell.y <= 2) {
    await stepToStandingCell(bot, cell, signal, { maxDrop: 2 });
    // The walk ends as the body leaves the edge: the drop itself takes a few ticks more.
    // Both: the flag alone is a tick old, and the height alone is reached while it still falls and drifts.
    const down = () => bot.entity.onGround && Math.floor(bot.entity.position.y + 0.01) === cell.y;
    for (let tick = 0; tick < 15 && !down(); tick += 1) await bot.waitForTicks(1);
    const at = bot.entity.position;
    if (down() && Math.floor(at.x) === cell.x && Math.floor(at.z) === cell.z) return;
  }
  const middle = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
  await navigationBackend().navigateToPosition(bot, middle, { range: 0.4, timeoutMs, signal });
}

/** Half as wide as a body. */
const BODY_REACH = 0.3;
const ASIDE_TRIES = 4;

/** The body stands where a block is to go. */
function bodyIn(ctx: SkillContext, cell: Vec3): boolean {
  const body = ctx.bot.entity?.position;
  return Boolean(
    body &&
    Math.abs(body.x - (cell.x + 0.5)) < 0.5 + BODY_REACH &&
    Math.abs(body.z - (cell.z + 0.5)) < 0.5 + BODY_REACH &&
    body.y < cell.y + 1 &&
    body.y + 1.8 > cell.y,
  );
}

/**
 * The server places no block where a body is, and the walk above counts as arrived there. On the wall it was building a
 * citizen was refused the same plank for nine minutes.
 */
async function stepOutOf(
  ctx: SkillContext,
  dest: Vec3,
  name: string,
  walk: { timeoutMs?: number },
): Promise<void> {
  const { bot } = ctx;
  if (typeof bot.setControlState !== "function") return;
  if (!bodyIn(ctx, dest) || bot.registry?.blocksByName[name]?.boundingBox === "empty") return;
  const { x, y, z } = bot.entity.position;
  const spots: Array<{ cell: Vec3; cost: number }> = [];
  for (let dx = -2; dx <= 2; dx += 1)
    for (let dz = -2; dz <= 2; dz += 1)
      for (let dy = -2; dy <= 1; dy += 1) {
        const cell = { x: dest.x + dx, y: dest.y + dy, z: dest.z + dz };
        if ((dx === 0 && dz === 0) || !isVerifiedStanding(bot, cell)) continue;
        // Down from the wall rather than along it: the next block of the wall goes there.
        const along = cell.y >= Math.floor(y + 0.01) ? 1 : 0;
        spots.push({ cell, cost: Math.hypot(cell.x + 0.5 - x, cell.z + 0.5 - z) + along });
      }
  spots.sort((a, b) => a.cost - b.cost);
  for (const { cell } of spots.slice(0, ASIDE_TRIES)) {
    if (ctx.signal?.aborted || !bodyIn(ctx, dest)) return;
    await goToCell(ctx, cell, Math.min(walk.timeoutMs ?? 5_000, 5_000));
  }
}

export async function placeBlock(
  ctx: SkillContext,
  itemName: string,
  position: Vec3,
  intent?: PlacementIntent,
  /**
   * Place only from here: for a block that faces the way its placer looks. `cell` is where to
   * walk to; `accepts` judges where the body actually ended up.
   */
  from?: { cell: Vec3; accepts: (body: Vec3) => boolean },
): Promise<ActionResult<{ name: string; position: Vec3; note?: string }>> {
  const started = Date.now();
  const bot = ctx.bot;
  const knowledge = minecraftKnowledge();
  const name = knowledge.normalizeItemName(itemName) || itemName;
  const expectedName = name.replace(/^minecraft:/, "");
  const dest = new Vec3Class(
    Math.floor(position.x),
    Math.floor(position.y),
    Math.floor(position.z),
  );
  const placementAllowed = () =>
    !ctx.authorizePlacement ||
    (ctx.authorizePlacement(dest) &&
      (!name.endsWith("_door") || ctx.authorizePlacement(dest.offset(0, 1, 0))));
  const recorded = () => {
    ctx.onBlockPlaced?.(expectedName, { x: dest.x, y: dest.y, z: dest.z });
    return ok({ name: expectedName, position }, Date.now() - started);
  };
  // An earlier try can have worked after it was given up: then this block is ours, and nothing is left to place.
  if (
    bot.blockAt(dest)?.name === expectedName &&
    placementAllowed() &&
    !(await missingPart(bot, dest, expectedName)) &&
    (await claimPlaced(bot, dest, expectedName))
  )
    return recorded();
  const unsafe = name.endsWith("_bed") ? refuseBedHere(bot) : undefined;
  if (unsafe) return unsafe;
  if (isFunctionalItem(name)) {
    const decision = evaluateFunctionalPlacement({
      item: name,
      purpose: intent?.purpose,
      position,
      getBlock: worldGetterFromBot(bot),
    });
    if (!decision.ok) {
      ctx.events?.emit(
        createEvent(
          "FunctionalBlockPlacedWithoutPurpose",
          {
            item: name,
            purpose: intent?.purpose,
            position,
            reason: decision.reason,
            blocked: true,
          },
          ctx.citizenId,
        ),
      );
      ctx.events?.emit(
        createEvent(
          "SystemIncident",
          {
            summary: `Blocked purposeless ${name} placement.`,
            error: decision.reason,
            code: decision.code ?? "PURPOSELESS_PLACEMENT",
          },
          ctx.citizenId,
        ),
      );
      return fail(
        decision.code ?? "PURPOSELESS_PLACEMENT",
        decision.reason ?? `Refusing to place ${name} without a valid context`,
        Date.now() - started,
        false,
        { item: name, position },
      );
    }
  }
  const item = bot.inventory.items().find((i) => i.name === name);
  if (!item) {
    return fail(
      "ITEM_NOT_FOUND",
      `Cannot place ${name}; none in inventory`,
      Date.now() - started,
      true,
    );
  }
  if (!placementAllowed())
    return fail("ACCESS_DENIED", "Placement target is not authorized", Date.now() - started, false);
  const occupant = bot.blockAt(dest);
  const overwrite = refuseAccidentalPropertyReplace(occupant?.name);
  if (!overwrite.ok) {
    return fail(overwrite.code, overwrite.error, Date.now() - started, false, {
      item: name,
      position,
      existingName: occupant?.name,
    });
  }
  const walk = { timeoutMs: ctx.timeoutMs ?? 16_000, signal: ctx.signal };
  if (from) {
    const stands = () => {
      const body = ctx.body.position();
      return Boolean(body && from.accepts(body));
    };
    // Not the general placing walk: it may end on any side of the block.
    if (!stands()) {
      // Navigation goals name the block to stand in.
      await navigationBackend().navigateNear(ctx.bot, from.cell, 0.5, walk);
      // Beside the cell counts as arrived: a citizen stood one block to the side of its doorway for five minutes.
      if (!stands() && !ctx.signal?.aborted && typeof ctx.bot.setControlState === "function")
        await goToCell(ctx, from.cell, Math.min(walk.timeoutMs, 5_000));
    }
    if (!stands())
      return fail(
        "PATH_BLOCKED",
        `Cannot stand where ${name} would face the right way; not placed`,
        Date.now() - started,
        true,
        { item: name, position },
      );
  } else {
    const move = await navigationBackend().navigateToPlaceBlock(ctx.bot, position, walk);
    if (!move.success) return move;
    await stepOutOf(ctx, dest, name, walk);
  }
  const existing = bot.blockAt(dest);
  if (existing && !knowledge.isReplaceable(existing.name) && existing.name !== "air") {
    const existingName = existing.name.replace(/^minecraft:/, "");
    // Idempotent only when the exact expected block is already present — no soft *_door wildcard.
    if (existingName === expectedName) {
      // Whoever places one of these counts it as their own on success.
      if (isFunctionalItem(name))
        return fail("PLACE_FAILED", alreadyThere(existingName), Date.now() - started, true, {
          item: name,
          position,
        });
      const data = { name: existing.name, position, note: alreadyThere(existingName) };
      return ok(data, Date.now() - started);
    }
    return fail(
      "PLACE_FAILED",
      `Cannot place ${name}; ${existing.name} already occupies that cell`,
      Date.now() - started,
      true,
    );
  }
  // The walk takes time: the stack may have been used, moved or split since.
  const inHand = bot.inventory.items().find((i) => i.name === name);
  if (!inHand)
    return fail(
      "ITEM_NOT_FOUND",
      `Cannot place ${name}; none left in inventory after the walk`,
      Date.now() - started,
      true,
    );
  try {
    await bot.equip(inHand, "hand");
  } catch (error) {
    return fail(
      "EQUIP_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  await lookAtPosition(ctx, position);

  const neighbors = [
    dest.offset(0, -1, 0),
    dest.offset(1, 0, 0),
    dest.offset(-1, 0, 0),
    dest.offset(0, 0, 1),
    dest.offset(0, 0, -1),
    dest.offset(0, 1, 0),
  ];
  let placed = false;
  let lastError = "no supporting neighbor";
  for (const n of neighbors) {
    if (ctx.signal?.aborted)
      return fail(
        "CANCELLED",
        "Placement cancelled before interacting with the world",
        Date.now() - started,
        false,
      );
    if (!placementAllowed())
      return fail(
        "ACCESS_DENIED",
        "Placement access changed before interacting with the world",
        Date.now() - started,
        false,
      );
    const nb = bot.blockAt(n);
    if (!nb || knowledge.isReplaceable(nb.name) || nb.name === "air" || nb.name === "cave_air")
      continue;
    try {
      await placeAgainst(ctx, nb, dest, expectedName, dest.minus(n));
      placed = true;
      break;
    } catch (error) {
      if (error instanceof PlacementUnansweredError)
        return fail("PLACE_FAILED", error.message, Date.now() - started, true, {
          item: name,
          position,
        });
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!placed) {
    const adj = neighbors
      .map(
        (n) =>
          `${Math.floor(n.x)},${Math.floor(n.y)},${Math.floor(n.z)}=${bot.blockAt(n)?.name ?? "null"}`,
      )
      .join(" ");
    return fail(
      "PLACE_FAILED",
      `Could not place ${name}: ${lastError} adj=${adj}`,
      Date.now() - started,
      true,
    );
  }
  // Promise resolve is insufficient — observe world for exact expected identity.
  const after = bot.blockAt(dest);
  if (!after || after.name === "air" || after.name === "cave_air") {
    return fail(
      "VERIFY_FAILED",
      `Block not present after place at ${position.x},${position.y},${position.z}`,
      Date.now() - started,
      true,
    );
  }
  const afterName = after.name.replace(/^minecraft:/, "");
  if (afterName !== expectedName) {
    return fail(
      "VERIFY_FAILED",
      `Expected ${expectedName} after place, observed ${afterName}`,
      Date.now() - started,
      true,
      { item: name, position, observed: after.name },
    );
  }
  const missing = await missingPart(bot, dest, expectedName);
  if (missing)
    return fail("VERIFY_FAILED", missing, Date.now() - started, true, { item: name, position });
  // Someone else can have put the same block there first. In creative mode placing uses nothing up.
  const ours = await claimPlaced(bot, dest, expectedName);
  if (ours === false && bot.game?.gameMode !== "creative") {
    // Whoever places one of these counts it as their own on success.
    if (isFunctionalItem(name))
      return fail("PLACE_FAILED", alreadyThere(expectedName), Date.now() - started, true, {
        item: name,
        position,
      });
    return ok(
      { name: after.name, position, note: alreadyThere(expectedName) },
      Date.now() - started,
    );
  }
  return recorded();
}
