import {
  alreadyInsideClaimedHome,
  cellCenter,
  executeReturnHome,
  findRefuge,
  closedIn,
  floatsSafely,
  floatTo,
  inOpenHole,
  describeLavaEscape,
  isLeavingLava,
  isStranded,
  isSurfacing,
  navigationBackend,
  onLavaEscape,
  onSurfacing,
  waitUntilClearOfLava,
  waitUntilAshore,
  type MinecraftBody,
} from "@civ/minecraft-adapter";
import {
  createEvent,
  fail,
  FOOD_ITEM_NAMES,
  LOG_BLOCK_NAMES,
  ok,
  type ActionResult,
  type EventBus,
  type ErrorCode,
  type Vec3,
} from "@civ/shared";
import {
  attack,
  collectItem,
  collectResource,
  climbOutOfHole,
  digStairsTo,
  holeAround,
  takeCover,
  enterBuiltShelter,
  getClearOfDanger,
  craftItem,
  cropAge,
  depositItems,
  climbDownTree,
  eatFood,
  eatUntilFed,
  isUpATree,
  huntAnimal,
  hasNameTag,
  isHuntable,
  equipItem,
  findBlock,
  fishAtShore,
  gatherSeeds,
  gatherWool,
  flee,
  mineBlock,
  mineKnownOre,
  observeNearby,
  obtainItem,
  placeBlock,
  plotCells,
  returnToSettlement,
  wander,
  workFarmPlot,
  withdrawItems,
  type PlacementIntent,
  type SkillContext,
} from "@civ/skills";
import { heldPlank, nextUnplaced, starterHut, worldBlocks } from "./blueprint.js";
import { plankForLog } from "./recipes.js";
import { stepOutOfWater } from "./water-step.js";
import {
  attackNamedCitizen,
  defendAgainstHostile,
  giveItem,
  hasFinishedShelter,
  holdsChestAndGoods,
  inviteNamedCitizen,
  joinCommunity,
  leaveCommunity,
  mayContribute,
  type OwnedProject,
  sleepInBed,
  workChosenFarm,
  placeHeldChest,
} from "./chosen-actions.js";
import {
  CHOICE_ONLY_ACTIONS,
  deferredCapabilityResult,
  enforceModelOriginatedPlan,
  isAllowlistedExecutorAction,
} from "./goal-dispatch.js";
import type { PlannedTask } from "./planner.js";
import type { CivilizationStore } from "./store.js";
import { groupChests, takeFromOwnChest } from "./own-chest.js";
import { noteContents, noteGone } from "./own-places.js";
import { chestOutOfSight, hasOwnChest, knownChest } from "./workstations.js";
import { blocksAway, WALK_BACK_BLOCKS, walkBackTo } from "./walk-back.js";
import { madeItem } from "./task-recovery.js";
import { bestCraftTarget } from "./tools.js";
import { executeBuildStructurePlan, type BuildStructureProject } from "./build-structure.js";
import {
  communityPhysicalState,
  physicalBlockKey,
  physicalScopeOf,
} from "./community-physical-state.js";
import type { SettlementProject } from "./projects.js";
import { assertMayUseChest } from "./property-safety.js";
import { cellClaimKey } from "./claims.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { Vec3 as Vec3Class } from "vec3";
import { spaceIdenticalFailures } from "./repeat-failure-wait.js";
import {
  GROUND_COVER,
  BASIC_SHELTER_ID,
  getBlueprint,
  minecraftKnowledge,
  PLANKS as WOOD_PLANKS,
  rotatedFootprint,
} from "@civ/minecraft-knowledge";
import { catalogHomeById } from "./available-homes.js";
import { chooseShelterSite } from "./shelter-site.js";
import { claimScopedHome, observedHomeCandidates, scopedHome } from "./scoped-home.js";
import { executeHouseholdStorage, executePersonalStorage, executeSleepAtHome } from "./home-ops.js";
import { housingTravelTarget, travelTowardHousingResult } from "./home-discovery.js";
import { scopedFishingSites, scopedMiningSites } from "./scoped-farm.js";

export type FoodGatherSuccess = {
  acquired: true;
  foodGained: number;
  foodCount: number;
  source: string;
};

/** True when a successful action also confirmed its durable write (or had none to confirm). */
export function persistConfirmed(result: ActionResult): boolean {
  if (!result.success) return false;
  const data = result.data;
  if (!data || typeof data !== "object") return true;
  if (!("persisted" in data)) return true;
  return (data as { persisted?: unknown }).persisted !== false;
}

/** Tasks whose success the skill itself verified in the world. */
const REMEMBERED_TASKS = new Set([
  "gather_wood",
  "mine_stone",
  "craft_tools",
  "work_farm",
  "sleep",
  "take_cover",
]);

/**
 * Episodic completion text, or undefined when we must not claim the goal was saved.
 * Physical success with persisted=false is not converted into a failure string.
 * Intermediate shelter steps (complete !== true) never write "Completed build_shelter".
 */
export function completionMemoryForTask(task: string, result: ActionResult): string | undefined {
  if (!result.success) {
    return `Task ${task} failed: ${result.error}`;
  }
  if (task === "gather_food") {
    const acquired =
      result.data &&
      typeof result.data === "object" &&
      (result.data as { acquired?: unknown }).acquired === true;
    if (!acquired) return undefined;
    const gained = (result.data as { foodGained?: number }).foodGained;
    return `Newly gathered food${typeof gained === "number" ? ` (+${gained})` : ""}`;
  }
  if (task === "build_shelter" || task === "build_community_shelter") {
    const complete =
      result.data &&
      typeof result.data === "object" &&
      (result.data as { complete?: unknown }).complete === true;
    if (!complete) return undefined;
    if (!persistConfirmed(result)) {
      return `Task ${task} succeeded physically but was not persisted`;
    }
    return `Completed ${task}`;
  }
  if ((result.data as { unfinished?: unknown } | undefined)?.unfinished === true) return undefined;
  if (task === "withdraw") {
    const { item, collected, whose } = result.data as {
      item?: string;
      collected?: number;
      whose?: string;
    };
    return item && collected
      ? `Took ${collected} ${item} out of your ${whose ?? "own"} chest`
      : undefined;
  }
  if (task === "mine_stone") {
    const { name, stoneGained, brokenBy } = result.data as {
      name?: string;
      stoneGained?: number;
      brokenBy?: string;
    };
    if (brokenBy)
      return `The ${name} you were digging went, by whom is not known; you hold ${stoneGained ? `${stoneGained} more stone` : "no more stone"} than before`;
    if (stoneGained === 0)
      return `Broke ${name}, but had not picked up anything from it when the task ended`;
  }
  if (task === "craft_tools") {
    const made = madeItem(result);
    if (made) return `Made ${made}`;
  }
  // Without these, a citizen that crafts and mines well would remember only its failures.
  if (REMEMBERED_TASKS.has(task)) return `Completed ${task}`;
  return undefined;
}

const PICKAXES = ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"];
const RIPE_BERRY_AGE = 2;
const MAX_HUNT_CANDIDATES = 3;
/** How far a citizen looks for food, and how it walks on when there is none: one way, turning where it is stopped. */
const FOOD_SIGHT = 32;
const FOOD_SEARCH_LEGS = 3;
const FOOD_SEARCH_STEP = 28;
/** After this it gets dark; monsters come out in the open. */
const DUSK_TICK = 12_000;
const FOOD_MOBS = new Set(["cow", "pig", "chicken", "sheep", "mooshroom"]);

/** How long an action waits for a body that is on its way out of the water. */
const ASHORE_WAIT_MS = 20_000;

/** What flees goes this far. */
const FLEE_BLOCKS = 18;
const FLOAT_AWAY_MS = 20_000;

const threatNear = (ctx: SkillContext) => ctx.body.nearbyEntities(12).find((e) => e.hostile);

/** A hole takes a few seconds to dig. */
const TOO_NEAR_TO_DIG = 6;

/** With a mob at arm's length the hole is a trap: it stands over it, and nothing can be put there. So first some way off. */
async function getClearOfMob(ctx: SkillContext): Promise<void> {
  const mob = threatNear(ctx);
  if (!mob || mob.distance > TOO_NEAR_TO_DIG || isStranded(ctx.bot)) return;
  if (closedIn(ctx.bot) || inOpenHole(ctx.bot)) return;
  await flee(ctx, mob.position, FLEE_BLOCKS);
}

/** Eating, or swimming away from a mob, can be done afloat. Everything else needs the ground. */
function worksAfloat(ctx: SkillContext, plan: PlannedTask): boolean {
  if (!floatsSafely(ctx.bot)) return false;
  if (plan.action === "eatFood") return true;
  const threat = plan.action === "flee" ? threatNear(ctx) : undefined;
  return Boolean(threat && findRefuge(ctx.bot, threat.position, FLEE_BLOCKS));
}

async function fleeAfloat(ctx: SkillContext, from: Vec3): Promise<ActionResult> {
  const started = Date.now();
  const refuge = findRefuge(ctx.bot, from, FLEE_BLOCKS);
  const there = refuge && (await floatTo(ctx.bot, refuge, FLOAT_AWAY_MS, ctx.signal));
  const spent = Date.now() - started;
  return there
    ? ok({ position: refuge }, spent)
    : fail("INTERRUPTED", "Did not get further away in the water", spent, true);
}

/**
 * Nothing once the body is ashore, or floats safely and can do this action there. A body that found no shore to climb
 * gets one try at a step per call.
 */
async function waitForDryLand(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  runtime: SettlementRuntime,
): Promise<ActionResult | undefined> {
  const started = Date.now();
  let tried = false;
  let why = "";
  while (isSurfacing(ctx.bot)) {
    const spent = Date.now() - started;
    if (ctx.signal?.aborted)
      return fail("CANCELLED", "Stopped while getting out of the water", spent, false);
    if (spent >= ASHORE_WAIT_MS)
      return fail("INTERRUPTED", `Still in the water${why}`, spent, true);
    if (worksAfloat(ctx, plan)) return undefined;
    // First the breath that eating or swimming away needs: both come before a step.
    const breathing = ["eatFood", "flee"].includes(plan.action) && !floatsSafely(ctx.bot);
    if (!tried && !breathing && isStranded(ctx.bot)) {
      tried = true;
      const refused = await stepOutOfWater(ctx, plan, store, runtime, (work) =>
        store.hasScopedOwnership() ? withScopedGather(ctx, store, work) : work(ctx),
      );
      if (refused) {
        why = `: ${refused}`;
        console.log(`[diag water] no step out of the water: ${refused}`);
      }
      continue;
    }
    await waitUntilAshore(ctx.bot, Math.min(250, ASHORE_WAIT_MS - spent), ctx.signal);
  }
  return undefined;
}

/**
 * Every action of a citizen starts here. None starts while its body comes up for air, but for what `worksAfloat`
 * allows, and one that runs when that begins is stopped: nothing it does would work, and starting it again is how
 * Atlas drowned. The same goes for a body that gets out of the way of lava.
 */
export async function executePlan(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  events: EventBus,
  runtime = new SettlementRuntime(),
): Promise<ActionResult> {
  if (isLeavingLava(ctx.bot)) {
    const started = Date.now();
    await waitUntilClearOfLava(ctx.bot, ctx.signal);
    // Its keys are still the reflex's: nothing that is started now would work.
    if (isLeavingLava(ctx.bot)) {
      const spent = Date.now() - started;
      return ctx.signal?.aborted
        ? fail("CANCELLED", "Stopped while getting away from lava", spent, false)
        : fail("INTERRUPTED", "Still getting away from lava", spent, true);
    }
  }
  const inWater = await waitForDryLand(ctx, plan, store, runtime);
  if (inWater) return inWater;
  const water = new AbortController();
  const lava = new AbortController();
  const stopListening = onSurfacing(ctx.bot, () => water.abort());
  const stopListeningForLava = onLavaEscape(ctx.bot, () => lava.abort());
  try {
    const signal = AbortSignal.any([
      water.signal,
      lava.signal,
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    const leavesHole = mustLeaveHole(ctx, plan);
    const outside = leavesHole ? mobOutside(ctx) : undefined;
    if (outside)
      return fail(
        "TARGET_UNREACHABLE",
        `You stayed in your closed hole: a ${outside.name} is ${Math.max(1, Math.round(outside.distance))} blocks away outside, and opening the hole would let it in`,
        0,
        true,
      );
    const inHole = leavesHole ? await leaveHole({ ...ctx, signal }, plan, store) : undefined;
    const inTree =
      DONE_ELSEWHERE.has(plan.action) && plan.action !== "mineBlock" && isUpATree(ctx)
        ? await leaveTree({ ...ctx, signal }, store)
        : undefined;
    const done = await runPlan({ ...ctx, signal }, plan, store, events, runtime);
    const stuck = inHole
      ? `you are in a hole and could not dig out: ${inHole}`
      : inTree && `you are up a tree: ${inTree}`;
    const result = stuck && !done.success ? { ...done, error: `${done.error} (${stuck})` } : done;
    const escape = lava.signal.aborted && (await waitUntilClearOfLava(ctx.bot, ctx.signal));
    const leaving = lava.signal.aborted && isLeavingLava(ctx.bot);
    if (!result.success && (escape || leaving) && !ctx.signal?.aborted)
      return {
        ...result,
        code: "INTERRUPTED",
        error: `Stopped for a reflex: ${escape ? describeLavaEscape(escape) : "still getting away from lava"}`,
        retryable: true,
      };
    return !result.success && water.signal.aborted && !ctx.signal?.aborted
      ? {
          ...result,
          code: "INTERRUPTED",
          error: "Was under water and swam up for air",
          retryable: true,
        }
      : result;
  } finally {
    stopListening();
    stopListeningForLava();
  }
}

/** Work that is done somewhere else than at the bottom of a hole. Mining goes on where the citizen stands. */
const DONE_ELSEWHERE = new Set([
  ...["depositItems", "withdrawItems", "returnHome", "travelTowardHousing", "returnToSettlement"],
  ...["goHome", "wander", "gatherFood", "craftItem", "obtainItem", "workFarmPlot"],
  ...["buildStructure", "buildShelter", "buildCommunityShelter", "mineBlock"],
]);

const mustLeaveHole = (ctx: SkillContext, plan: PlannedTask): boolean =>
  DONE_ELSEWHERE.has(plan.action) && plan.task !== "mine_stone" && holeAround(ctx) !== undefined;

/** As near as this, a mob sends a citizen in the open running. */
const MOB_AT_THE_HOLE = 8;

/**
 * A mob that would come in as soon as this closed hole is opened. One citizen opened and closed its hole 50 times in a
 * run beside a waiting zombie, until that stood where the lid goes. A mob in a cave farther down does not count. By day
 * it goes out all the same: one zombie in the shade kept a citizen in its hole from morning to evening.
 */
function mobOutside(ctx: SkillContext): { name: string; distance: number } | undefined {
  if (isLightOut(ctx) || !closedIn(ctx.bot)) return undefined;
  const { y } = ctx.bot.entity.position;
  return ctx.body
    .nearbyEntities(MOB_AT_THE_HOLE)
    .find((e) => e.hostile && e.distance < MOB_AT_THE_HOLE && e.position.y >= y + 0.5);
}

/** Out of a hole no walk leads out of, on the way to the chosen work. Returns why it is still in one, if it is. */
async function leaveHole(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
): Promise<string | undefined> {
  if (plan.action === "craftItem" && (await findBlock(ctx, ["crafting_table"], 4)).success)
    return undefined;
  const out = store.hasScopedOwnership()
    ? await withScopedGather(ctx, store, (scopedCtx) => climbOutOfHole(scopedCtx))
    : await climbOutOfHole(ctx);
  return out.success || ctx.signal?.aborted ? undefined : out.error;
}

/** Down to the ground first, on the way to work elsewhere. Returns why it is still up there, if it is. */
async function leaveTree(ctx: SkillContext, store: CivilizationStore): Promise<string | undefined> {
  const down = store.hasScopedOwnership()
    ? await withScopedGather(ctx, store, (scopedCtx) => climbDownTree(scopedCtx))
    : await climbDownTree(ctx);
  return down.success || ctx.signal?.aborted ? undefined : down.error;
}

async function runPlan(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  events: EventBus,
  runtime: SettlementRuntime,
): Promise<ActionResult> {
  if (isAllowlistedExecutorAction(plan.action)) plan = enforceModelOriginatedPlan(plan);
  events.emit(
    createEvent(
      "ActionStarted",
      { action: plan.action, task: plan.task, source: plan.source, reason: plan.reason },
      ctx.citizenId,
    ),
  );

  let result: ActionResult;
  const action =
    CHOICE_ONLY_ACTIONS.has(plan.action) && plan.source !== "llm" ? "notChosen" : plan.action;
  switch (action) {
    case "notChosen":
      result = fail("ACCESS_DENIED", "Only the citizen's own choice may do this", 0, false);
      break;
    case "sleepInBed":
      result = await sleepInBed(ctx, store, {
        sleepAtHome: () => executeScopedHomeUse(ctx, "sleep", store),
        place: (run) => withScopedGather(ctx, store, run),
        inTheWay: inPlannedBuildings(ctx, store),
      });
      if (!result.success && result.code === "BED_MISSING") noteGone(ctx, store, "bed");
      break;
    case "giveItem":
      result = await giveItem(ctx, store, plan.targetName, plan.item, plan.count ?? 1, events);
      break;
    case "attackCitizen":
      result = await attackNamedCitizen(ctx, store, plan.targetName);
      break;
    case "leaveCommunity":
      result = leaveCommunity(ctx, store, events);
      break;
    case "inviteCitizen":
      result = inviteNamedCitizen(ctx, store, plan.targetName);
      break;
    case "joinCommunity":
      result = joinCommunity(ctx, store, plan.targetName, events);
      break;
    case "eatFood": {
      result = await (plan.source === "llm" ? eatUntilFed(ctx) : eatFood(ctx));
      const eaten = result.success ? (result.data as { consumed?: boolean }) : undefined;
      if (plan.source === "llm" && eaten?.consumed === false)
        result = fail("VERIFY_FAILED", "Nothing was observed to be eaten", 0, true);
      break;
    }
    case "flee": {
      const hostile = threatNear(ctx);
      const from = hostile?.position ?? ctx.body.position() ?? { x: 0, y: 64, z: 0 };
      result = isStranded(ctx.bot)
        ? await fleeAfloat(ctx, from)
        : await flee(ctx, from, FLEE_BLOCKS);
      break;
    }
    case "attack": {
      if (plan.source !== "llm") {
        result = await attack(ctx);
        break;
      }
      // A chosen defence is a fight with the nearest hostile mob, not one swing at it.
      result = await defendAgainstHostile(ctx);
      break;
    }
    case "depositItems": {
      if (plan.task === "deposit_personal" || plan.task === "deposit_household") {
        result = await executeHomeStorage(
          ctx,
          plan,
          store,
          events,
          runtime,
          "deposit",
          plan.task === "deposit_personal" ? "personal" : "household",
        );
        break;
      }
      if (!store.hasScopedOwnership()) {
        result = await depositItems(ctx);
        break;
      }
      // Decided once: what it puts away is never shared because its own chest turns out to be unreachable or gone.
      let withGroup = !hasOwnChest(ctx, store);
      let chest = knownChest(ctx, store, withGroup);
      if (!chest && plan.source === "llm" && holdsChestAndGoods(ctx)) {
        const placed = await withScopedGather(ctx, store, (scoped) =>
          placeHeldChest(scoped, inPlannedBuildings(ctx, store)),
        );
        if (!placed.success && !chestOutOfSight(ctx, store, withGroup)) {
          result = placed;
          break;
        }
        withGroup &&= !hasOwnChest(ctx, store);
        chest = knownChest(ctx, store, withGroup);
      }
      if (plan.source === "llm") {
        const own = chest
          ? { position: chest, groupOnly: undefined }
          : chestOutOfSight(ctx, store, withGroup);
        const notThere =
          own && (await walkBackTo(ctx, own.position, own.groupOnly ? "group's chest" : "chest"));
        if (notThere) {
          result = notThere;
          break;
        }
        chest = knownChest(ctx, store, withGroup);
      }
      if (!chest) {
        noteGone(ctx, store, "chest");
        const kept = !withGroup && groupChests(ctx, store).length > 0;
        const why = hasOwnChest(ctx, store) ? "cannot be used from here" : "is no longer there";
        result = fail(
          "CONTAINER_NOT_FOUND",
          kept
            ? `Your own chest ${why}, and nothing was put into your group's chest`
            : "No chest that you may use is available",
          0,
          true,
        );
        break;
      }
      const access = assertMayUseChest(
        store,
        ctx.citizenId,
        chest,
        "communal",
        ctx.bot.game?.dimension,
      );
      if (!access.success) {
        result = access;
        break;
      }
      const key = cellClaimKey(chest.x, chest.y, chest.z);
      if (!ctx.citizenId || !runtime.claims.tryClaim("container", key, ctx.citizenId, 30_000)) {
        result = fail("CONTAINER_BUSY", "Chest is in use or has no authenticated owner", 0, true);
        break;
      }
      // Only the item that was named. A word that is no item, or the chest itself, names nothing: then everything.
      const wanted = plan.item && minecraftKnowledge().normalizeItemName(plan.item);
      const named =
        wanted && wanted !== "chest" && minecraftKnowledge().getItem(wanted) ? wanted : undefined;
      const held = named && heldCounts(ctx)[named];
      // Naming more than it holds stores what it holds.
      const count = held && plan.count ? Math.min(plan.count, held) : undefined;
      try {
        result = await withMembershipAbort(ctx, store, (scopedCtx) =>
          withScopedContainer(scopedCtx, store, chest, (containerCtx) =>
            depositItems(keepingClaim(containerCtx, runtime, key), named, chest, count),
          ),
        );
        if (result.success)
          noteContents(
            ctx,
            store,
            chest,
            (result.data as { contents?: Record<string, number> }).contents,
          );
      } finally {
        runtime.claims.release("container", key, ctx.citizenId);
      }
      break;
    }
    case "withdrawItems": {
      if (plan.source === "llm") {
        // Its own chests, then its current group's. Every check is made again while the chest is used.
        result = await takeFromOwnChest(ctx, store, plan.item, plan.count, async (chest, take) => {
          const key = cellClaimKey(chest.x, chest.y, chest.z);
          const claim = () =>
            Boolean(ctx.citizenId) &&
            runtime.claims.tryClaim("container", key, ctx.citizenId!, 30_000);
          if (!claim()) return fail("CONTAINER_BUSY", "Chest is in use", 0, true);
          try {
            return await withMembershipAbort(ctx, store, (scopedCtx) =>
              withScopedContainer(scopedCtx, store, chest, (chestCtx) =>
                take({
                  ...chestCtx,
                  // Several stacks can outlast one claim, so it is renewed at every check.
                  authorizeContainer: (cell) =>
                    claim() && (chestCtx.authorizeContainer?.(cell) ?? false),
                }),
              ),
            );
          } finally {
            runtime.claims.release("container", key, ctx.citizenId);
          }
        });
        break;
      }
      if (!plan.item || !Number.isSafeInteger(plan.count) || (plan.count ?? 0) <= 0) {
        result = fail(
          "INVALID_ARGUMENT",
          "Withdrawal requires an item and positive count",
          0,
          false,
        );
        break;
      }
      if (plan.task === "withdraw_personal" || plan.task === "withdraw_household") {
        result = await executeHomeStorage(
          ctx,
          plan,
          store,
          events,
          runtime,
          "withdraw",
          plan.task === "withdraw_personal" ? "personal" : "household",
        );
        break;
      }
      const chest = knownChest(ctx, store);
      if (!chest) {
        result = fail("CONTAINER_NOT_FOUND", "No authorized chest is available", 0, true);
        break;
      }
      const access = assertMayUseChest(
        store,
        ctx.citizenId,
        chest,
        "communal",
        ctx.bot.game?.dimension,
      );
      if (!access.success) {
        result = access;
        break;
      }
      const key = cellClaimKey(chest.x, chest.y, chest.z);
      if (!ctx.citizenId || !runtime.claims.tryClaim("container", key, ctx.citizenId, 30_000)) {
        result = fail("CONTAINER_BUSY", "Chest is in use or has no authenticated owner", 0, true);
        break;
      }
      try {
        result = await withMembershipAbort(ctx, store, (scopedCtx) =>
          withScopedContainer(scopedCtx, store, chest, (containerCtx) =>
            withdrawItems(keepingClaim(containerCtx, runtime, key), plan.item!, plan.count!, chest),
          ),
        );
      } finally {
        runtime.claims.release("container", key, ctx.citizenId);
      }
      break;
    }
    case "observeNearby":
      result = await observeNearby(ctx);
      break;
    case "claimHome": {
      if (!ctx.citizenId || !store.getCommunityDirectory().communityOf(ctx.citizenId)) {
        result = fail(
          "ACCESS_DENIED",
          "Home claims require authenticated community membership",
          0,
          false,
        );
        break;
      }
      const home = catalogHomeById(plan.item);
      if (!store.hasCommunities() || !home) {
        result = fail("INVALID_ARGUMENT", "A community and known home must be selected", 0, false);
        break;
      }
      const bed = ctx.bot.blockAt(new Vec3Class(home.bed.x, home.bed.y, home.bed.z));
      const chest = ctx.bot.blockAt(
        new Vec3Class(home.personalChest.x, home.personalChest.y, home.personalChest.z),
      );
      if (!bed?.name.endsWith("_bed") || chest?.name !== "chest") {
        result = fail(
          "HOME_MISSING",
          "The selected home's bed and chest must be observed before claiming it",
          0,
          true,
        );
        break;
      }
      result = claimScopedHome(
        store,
        ctx.citizenId,
        ctx.bot.game?.dimension,
        plan.item,
        ctx.body.position(),
      );
      break;
    }
    case "returnHome":
    case "waitInsideHome":
    case "sleep":
      result = await executeScopedHomeUse(
        ctx,
        plan.action as "returnHome" | "waitInsideHome" | "sleep",
        store,
      );
      break;
    case "travelTowardHousing":
      result = store.hasCommunities()
        ? await withMembershipAbort(ctx, store, (scopedCtx) =>
            executeScopedHousingTravel(scopedCtx, plan),
          )
        : fail("UNSUPPORTED_ACTION", "Housing travel requires an observed destination", 0, false);
      break;
    case "returnToSettlement":
      result = store.hasCommunities()
        ? await withMembershipAbort(ctx, store, async (scopedCtx) => {
            const chest = knownChest(scopedCtx, store);
            return chest
              ? returnToSettlement(scopedCtx, chest)
              : fail(
                  "TARGET_UNREACHABLE",
                  "No authorized settlement destination is available",
                  0,
                  true,
                );
          })
        : await returnToSettlement(
            ctx,
            store.getSettlement().origin ?? store.getSettlement().storage,
          );
      break;
    case "goHome":
      result = await goHome(ctx, store);
      break;
    case "takeCover":
      await getClearOfMob(ctx);
      result = store.hasScopedOwnership()
        ? await withScopedGather(ctx, store, takeCover)
        : await takeCover(ctx);
      break;
    case "seekSafety":
      result = await executeScopedSafety(ctx, store);
      break;
    case "blocked":
      result = fail(blockedCode(plan.blocked?.code), plan.reason, 0, false, plan.blocked);
      break;
    case "wander":
      result = await wander(ctx, 28);
      break;
    case "gatherFood":
      result = store.hasScopedOwnership()
        ? await withScopedGather(ctx, store, gatherFood)
        : await gatherFood(ctx);
      break;
    case "craftItem": {
      // A named item means one more of it (or the count asked), whatever is already held.
      const named = plan.item && plankOfHeldWood(ctx, plan.item);
      const total = named
        ? ctx.bot.inventory
            .items()
            .filter((item) => item.name === named)
            .reduce((sum, item) => sum + item.count, plan.count ?? 1)
        : 1;
      const gathered = named ? await gatherUncraftable(ctx, store, named, total) : undefined;
      if (gathered && (!gathered.success || !named?.endsWith("_bed"))) {
        result = gathered;
        break;
      }
      result = store.hasScopedOwnership()
        ? await withMembershipAbort(ctx, store, (scopedCtx) =>
            executeScopedCraft(scopedCtx, plan, store, events, named, total),
          )
        : named
          ? await obtainItem(ctx, named, total)
          : await bootstrapTools(ctx);
      break;
    }
    case "obtainItem":
      if (!plan.item || !Number.isSafeInteger(plan.count ?? 1) || (plan.count ?? 1) < 1) {
        result = fail("INVALID_ARGUMENT", "Obtain requires an item and positive count", 0, false);
      } else {
        result = store.hasScopedOwnership()
          ? await withMembershipAbort(ctx, store, (scopedCtx) =>
              executeScopedCraft(scopedCtx, plan, store, events, plan.item, plan.count ?? 1),
            )
          : await obtainItem(ctx, plan.item, plan.count ?? 1);
      }
      break;
    case "workFarmPlot": {
      const work = (farmPlan: PlannedTask) =>
        store.hasScopedOwnership()
          ? withMembershipAbort(ctx, store, (scopedCtx) =>
              executeScopedFarm(scopedCtx, farmPlan, store),
            )
          : farmPlan.target
            ? workFarmPlot(ctx, {
                origin: farmPlan.target,
                size: 3,
                maxHarvest: farmPlan.count,
              })
            : Promise.resolve(
                fail("INVALID_ARGUMENT", "Farm work requires a selected plot", 0, false),
              );
      // A plot of its own is walked back to. One too far for that must not keep it from starting another.
      const plot =
        plan.source !== "llm" || (plan.target && blocksAway(ctx, plan.target) <= WALK_BACK_BLOCKS)
          ? plan.target
          : undefined;
      const farm = async () => {
        if (plan.source !== "llm") return work(plan);
        if (!plot) return workChosenFarm(ctx, store, (origin) => work({ ...plan, target: origin }));
        return (await walkBackTo(ctx, plot, "farm plot")) ?? work({ ...plan, target: plot });
      };
      result = await farm();
      // The plot and hoe are there and only seeds are missing: the citizen's own body gets them, as it gets wood for a
      // shelter. Nothing else offered to it can.
      if (plan.source === "llm" && !result.success && result.code === "ITEM_NOT_FOUND") {
        const seeds = store.hasScopedOwnership()
          ? await withScopedGather(ctx, store, gatherSeeds)
          : await gatherSeeds(ctx);
        result = seeds.success ? await farm() : seeds;
      }
      break;
    }
    case "fishShore":
      result = store.hasScopedOwnership()
        ? await withMembershipAbort(ctx, store, (scopedCtx) =>
            executeScopedFishing(scopedCtx, plan, store),
          )
        : plan.target
          ? await fishAtShore(ctx, { searchOrigin: plan.target, casts: plan.count })
          : fail("INVALID_ARGUMENT", "Fishing requires a selected shore", 0, false);
      break;
    case "mineOre":
      result = store.hasScopedOwnership()
        ? await withMembershipAbort(ctx, store, (scopedCtx) =>
            executeScopedMining(scopedCtx, plan, store),
          )
        : plan.target && plan.item
          ? await mineKnownOre(ctx, {
              searchOrigin: plan.target,
              resource: plan.item,
              amount: plan.count,
            })
          : fail("INVALID_ARGUMENT", "Mining requires a resource and selected site", 0, false);
      break;
    case "buildStructure": {
      result =
        (await getClearOfDanger(ctx)) ??
        (store.hasScopedOwnership()
          ? await withScopedGather(ctx, store, (scopedCtx) =>
              executeConstruction(scopedCtx, plan, store, runtime, events),
            )
          : await executeConstruction(ctx, plan, store, runtime, events));
      break;
    }
    case "buildShelter":
      result =
        (await getClearOfDanger(ctx)) ??
        (store.hasScopedOwnership()
          ? await withScopedGather(ctx, store, (scopedCtx) =>
              buildScopedShelter(scopedCtx, plan, store, runtime, events),
            )
          : await buildShelter(ctx, store));
      break;
    case "buildCommunityShelter":
      result = await buildForCommunity(ctx, plan, store, runtime, events);
      break;
    case "mineBlock":
      result = store.hasScopedOwnership()
        ? await withScopedGather(ctx, store, (scopedCtx) => gatherByTask(scopedCtx, plan.task))
        : await gatherByTask(ctx, plan.task);
      break;
    case "deferCapability":
      result = deferredCapabilityResult(plan.task);
      break;
    default:
      result = fail(
        "UNSUPPORTED_ACTION",
        `Unsupported action '${plan.action}' for task '${plan.task}' — refusing silent wood-mining fallback`,
        0,
        false,
      );
      break;
  }

  await spaceIdenticalFailures(
    ctx.bot,
    JSON.stringify([plan.action, plan.task, plan.item, plan.target, plan.targetName]),
    result,
    ctx.signal,
  );

  const foodMeta = foodResultMeta(result);
  events.emit(
    createEvent(
      result.success ? "ActionCompleted" : "ActionFailed",
      {
        action: plan.action,
        task: plan.task,
        success: result.success,
        persisted: result.success ? persistConfirmed(result) : false,
        code: result.success ? undefined : result.code,
        error: result.success ? undefined : result.error,
        ...(foodMeta ? { food: foodMeta } : {}),
      },
      ctx.citizenId,
    ),
  );

  // Only sync settlement resources when food was newly acquired or other actions succeeded.
  if (result.success && ctx.citizenId && foodMeta?.acquired !== false) {
    const sync = updateSettlementFromInventory(ctx, store);
    if (sync && !sync.ok && sync.reason === "error") {
      events.emit(
        createEvent(
          "ErrorOccurred",
          {
            error: `Settlement sync failed after ${plan.task}: ${sync.error instanceof Error ? sync.error.message : String(sync.error)}`,
            durable: false,
          },
          ctx.citizenId,
        ),
      );
    }
  }
  return result;
}

function blockedCode(code: string | undefined): ErrorCode {
  const accepted = new Set<ErrorCode>([
    "HOME_MISSING",
    "ACCESS_DENIED",
    "SEARCH_EXHAUSTED",
    "MISSING_TOOL",
    "CLAIM_CONFLICT",
  ]);
  return code && accepted.has(code as ErrorCode) ? (code as ErrorCode) : "INVALID_ARGUMENT";
}

async function executeScopedHomeUse(
  ctx: SkillContext,
  action: "returnHome" | "waitInsideHome" | "sleep",
  store: CivilizationStore,
): Promise<ActionResult> {
  const scoped = store.hasCommunities();
  const initial = scoped
    ? scopedHome(store, ctx.citizenId, ctx.bot.game?.dimension)
    : ctx.citizenId
      ? store.getCitizenHome(ctx.citizenId)
      : undefined;
  if (!initial || initial.status !== "active")
    return fail("HOME_MISSING", "No authorized active home is available", 0, false);
  const stillAuthorized = () =>
    !scoped || scopedHome(store, ctx.citizenId, ctx.bot.game?.dimension)?.homeId === initial.homeId;
  const abort = new AbortController();
  const relayAbort = () => abort.abort();
  ctx.signal?.addEventListener("abort", relayAbort, { once: true });
  if (ctx.signal?.aborted) abort.abort();
  const unsubscribe = scoped
    ? store.onMembershipChange((citizenId) => {
        if (citizenId === ctx.citizenId) abort.abort();
      })
    : () => {};
  const scopedContext = { ...ctx, signal: abort.signal };
  try {
    if (abort.signal.aborted || !stillAuthorized())
      return fail("ACCESS_DENIED", "Home access is no longer authorized", 0, false);
    const result =
      action === "returnHome"
        ? await executeReturnHome(ctx.bot, {
            home: initial.origin,
            bed: initial.bed,
            entrance: initial.entrance,
            timeoutMs: ctx.timeoutMs,
            signal: abort.signal,
          })
        : await executeSleepAtHome(scopedContext, store, { authorized: stillAuthorized });
    if (abort.signal.aborted && result.success)
      return fail(
        "CANCELLED",
        "Home use cancelled after membership or shutdown change",
        result.durationMs,
        false,
      );
    return result;
  } finally {
    unsubscribe();
    ctx.signal?.removeEventListener("abort", relayAbort);
  }
}

async function executeScopedHousingTravel(
  ctx: SkillContext,
  plan: PlannedTask,
): Promise<ActionResult> {
  const observation = ctx.body.observe();
  if (
    !ctx.bot.game?.dimension ||
    observation.dimension?.replace(/^minecraft:/, "") !==
      ctx.bot.game.dimension.replace(/^minecraft:/, "")
  )
    return fail(
      "ACCESS_DENIED",
      "Housing observation does not match the current dimension",
      0,
      false,
    );
  const home = observedHomeCandidates(observation).find((candidate) => candidate.id === plan.item);
  if (!home)
    return fail(
      "ACCESS_DENIED",
      "The selected housing destination is not in the citizen's observations",
      0,
      false,
    );
  const moved = await navigationBackend().navigateNear(ctx.bot, housingTravelTarget(home), 2, {
    timeoutMs: ctx.timeoutMs ?? 20_000,
    signal: ctx.signal,
  });
  return travelTowardHousingResult({ home, position: ctx.body.position(), moved });
}

async function executeScopedSafety(
  ctx: SkillContext,
  store: CivilizationStore,
): Promise<ActionResult> {
  const home = store.hasCommunities()
    ? scopedHome(store, ctx.citizenId, ctx.bot.game?.dimension)
    : ctx.citizenId
      ? store.getCitizenHome(ctx.citizenId)
      : undefined;
  if (!home || home.status !== "active")
    return fail("HOME_MISSING", "No authorized shelter is available", 0, true);
  const arrived = await executeScopedHomeUse(ctx, "returnHome", store);
  if (!arrived.success) return arrived;
  if (
    ctx.signal?.aborted ||
    (store.hasCommunities() &&
      scopedHome(store, ctx.citizenId, ctx.bot.game?.dimension)?.homeId !== home.homeId)
  )
    return fail("CANCELLED", "Shelter access changed during travel", arrived.durationMs, false);
  const here = ctx.body.position();
  const roof = ctx.bot.blockAt(
    new Vec3Class(
      Math.floor(home.origin.x),
      Math.floor(home.origin.y) + 2,
      Math.floor(home.origin.z),
    ),
  );
  if (
    !here ||
    !alreadyInsideClaimedHome(here, cellCenter(home.origin)) ||
    !roof ||
    roof.boundingBox !== "block"
  )
    return fail(
      "TARGET_UNREACHABLE",
      "The authorized home does not provide verified cover",
      arrived.durationMs,
      true,
    );
  if (ctx.body.nearbyEntities(8).some((entity) => entity.hostile))
    return fail(
      "HOSTILE_NEARBY",
      "The authorized shelter is not currently safe",
      arrived.durationMs,
      true,
    );
  return ok({ verified: true, quality: "safe", position: here }, arrived.durationMs);
}

function foodResultMeta(
  result: ActionResult,
): { acquired: boolean; foodGained?: number; alreadyHadFood?: boolean } | undefined {
  if (!result.success || !result.data || typeof result.data !== "object") return undefined;
  const data = result.data as Record<string, unknown>;
  if (data.acquired === true && typeof data.foodGained === "number") {
    return { acquired: true, foodGained: data.foodGained };
  }
  return undefined;
}

const STONE_BLOCKS = ["stone", "cobblestone", "deepslate"];
const NO_WAY_TO_STONE = new Set([
  ...["BLOCK_NOT_FOUND", "TARGET_UNREACHABLE", "PATH_BLOCKED", "PATH_FAILED", "STUCK"],
  ...["TIMEOUT", "HAZARD_BLOCKED"],
]);
const STONE_ITEMS = new Set([...STONE_BLOCKS, "cobbled_deepslate"]);
const countStone = (ctx: SkillContext): number =>
  ctx.bot.inventory
    .items()
    .filter((item) => STONE_ITEMS.has(item.name))
    .reduce((sum, item) => sum + item.count, 0);

async function gatherByTask(ctx: SkillContext, task: string): Promise<ActionResult> {
  if (task === "mine_stone") {
    const pick = ctx.bot.inventory.items().find((i) => PICKAXES.includes(i.name));
    if (pick) {
      await equipItem(ctx, pick.name);
    }
    const before = countStone(ctx);
    let mined = await mineBlock(ctx, STONE_BLOCKS, 48);
    if (!mined.success && mined.code === "BLOCK_NOT_FOUND") {
      await wander(ctx, 28);
      mined = await mineBlock(ctx, STONE_BLOCKS, 48);
    }
    // No way leads to the stone found, or none was found: under the earth there is some. Bare hands would gain none.
    if (pick && !mined.success && NO_WAY_TO_STONE.has(mined.code) && !ctx.signal?.aborted) {
      const down = await digStairsTo(ctx, STONE_BLOCKS);
      if (!down.success)
        return down.code === "TARGET_UNREACHABLE"
          ? { ...mined, error: `${mined.error}. ${down.error}` }
          : down;
      mined = ok(
        {
          name: down.data.name,
          position: down.data.position,
          excavated: true as const,
          resourceAcquired: false as const,
        },
        down.durationMs,
      );
    }
    if (!mined.success)
      return pick || !NO_WAY_TO_STONE.has(mined.code)
        ? mined
        : { ...mined, error: `${mined.error}. Without a pickaxe you do not dig down to it` };
    await collectItem(ctx, undefined, 8);
    // The dig is done whether or not its drop was picked up: say which, and do not call it a failure.
    // Not called `collected`: that at 0 would count as work not done.
    const stoneGained = Math.max(0, countStone(ctx) - before);
    return ok({ ...mined.data, stoneGained }, mined.durationMs);
  }
  return gatherWood(ctx);
}

/** Count log items currently in inventory (evidence for wood success). */
export function countInventoryLogs(ctx: SkillContext): number {
  return ctx.bot.inventory
    .items()
    .filter((i) => (LOG_BLOCK_NAMES as readonly string[]).includes(i.name))
    .reduce((s, i) => s + i.count, 0);
}

/**
 * Wood gathering succeeds only when inventory logs newly increase.
 * Excavating a log without gaining it in inventory is RESOURCE_NOT_ACQUIRED (retryable).
 */
/** Codes that mean "every log in range is used up, too high or unreachable": look for another tree. */
export function shouldSearchForAnotherTree(code: string | undefined): boolean {
  return (
    code === "BLOCK_NOT_FOUND" ||
    code === "VERIFY_FAILED" ||
    code === "TARGET_UNREACHABLE" ||
    code === "PATH_BLOCKED" ||
    code === "PATH_FAILED"
  );
}

export async function gatherWood(ctx: SkillContext, amount = 1): Promise<ActionResult> {
  const logsBefore = countInventoryLogs(ctx);
  let attempt = await collectResource(ctx, LOG_BLOCK_NAMES, amount, 48);
  if (!attempt.success && shouldSearchForAnotherTree(attempt.code)) {
    const walked = await wander(ctx, 28);
    if (!walked.success) return walked;
    attempt = await collectResource(ctx, LOG_BLOCK_NAMES, amount, 48);
  }
  return finalizeWoodGather(ctx, logsBefore, attempt);
}

export function finalizeWoodGather(
  ctx: SkillContext,
  logsBefore: number,
  attempt: ActionResult,
): ActionResult {
  // collectResource reports "broke a log but no drop reached inventory" as ITEM_NOT_FOUND;
  // for wood that is the same honest outcome as an unchanged log count.
  if (!attempt.success && attempt.code === "ITEM_NOT_FOUND") {
    return fail(
      "RESOURCE_NOT_ACQUIRED",
      attempt.details?.brokenBy
        ? attempt.error
        : `Excavated a log but inventory log count did not increase${attempt.details?.dropLeft ? `: ${String(attempt.details.dropLeft)}` : ""}`,
      attempt.durationMs,
      true,
      { workComplete: false },
    );
  }
  if (!attempt.success) return attempt;
  const gained = countInventoryLogs(ctx) - logsBefore;
  if (gained > 0) {
    const data = attempt.data as Record<string, unknown>;
    return ok({ ...data, resourceAcquired: true, logsGained: gained }, attempt.durationMs);
  }
  return fail(
    "RESOURCE_NOT_ACQUIRED",
    "Excavated a log but inventory log count did not increase",
    attempt.durationMs,
    true,
    { workComplete: false },
  );
}

/** Count edible items currently in inventory (evidence for gather_food success). */
export function countInventoryFood(ctx: SkillContext): number {
  return ctx.bot.inventory
    .items()
    .filter((i) => FOOD_ITEM_NAMES.has(i.name))
    .reduce((s, i) => s + i.count, 0);
}

/**
 * gather_food succeeds only when inventory food newly increases.
 * Already-owned food is never credited; gathering is still attempted so a citizen
 * holding some food can acquire more. Holding food with nothing new found is FOOD_NOT_ACQUIRED.
 * Never treats log mining as food acquisition.
 */
export async function gatherFood(ctx: SkillContext): Promise<ActionResult> {
  const started = Date.now();
  let result = await gatherFoodInSight(ctx);
  let angle = Math.random() * Math.PI * 2;
  let walks = 0;
  for (let leg = 0; leg < FOOD_SEARCH_LEGS && nothingToEatInSight(result); leg += 1) {
    if (!ctx.bot.entity?.position || !isLightOut(ctx) || threatNear(ctx)) break;
    const walked = await wander(ctx, FOOD_SEARCH_STEP, angle);
    if (ctx.signal?.aborted)
      return fail("CANCELLED", "Looking for food was stopped", Date.now() - started, false);
    if (walked.success) walks += 1;
    else angle += Math.PI / 2;
    result = await gatherFoodInSight(ctx);
  }
  if (!nothingToEatInSight(result) || result.success || walks === 0) return result;
  return {
    ...result,
    error: `${result.error}. You also walked on and looked from ${walks} more ${walks === 1 ? "place" : "places"}`,
    durationMs: Date.now() - started,
  };
}

/** The search itself found nothing: not a hunt or a harvest that went wrong. */
const nothingToEatInSight = (result: ActionResult): boolean =>
  !result.success && result.details?.noFoodInSight === true;

const isLightOut = (ctx: SkillContext): boolean => {
  const tick = ctx.bot.time?.timeOfDay;
  return typeof tick === "number" && tick < DUSK_TICK;
};

/** In one run a citizen went after the same cow in a pit 25 times, 20 s each. */
const LEAVE_ANIMAL_MS = 5 * 60_000;
/** One that has walked this far since may be reached another way. */
const MOVED_ON_BLOCKS = 6;
const notCaught = new WeakMap<object, Map<number, { until: number; at: Vec3 }>>();

function leaveAnimal(ctx: SkillContext, { id, position }: { id: number; position: Vec3 }): void {
  const left = notCaught.get(ctx.bot) ?? new Map<number, { until: number; at: Vec3 }>();
  notCaught.set(ctx.bot, left.set(id, { until: Date.now() + LEAVE_ANIMAL_MS, at: position }));
}

function isLeftAlone(ctx: SkillContext, { id, position }: { id: number; position: Vec3 }): boolean {
  const left = notCaught.get(ctx.bot)?.get(id);
  return (
    left !== undefined &&
    Date.now() < left.until &&
    Math.hypot(position.x - left.at.x, position.y - left.at.y, position.z - left.at.z) <
      MOVED_ON_BLOCKS
  );
}

async function gatherFoodInSight(ctx: SkillContext): Promise<ActionResult> {
  const foodBefore = countInventoryFood(ctx);
  // A young bush drops nothing and is destroyed by digging it, so only ripe ones are food.
  const picking: SkillContext = {
    ...ctx,
    skipBlock: (position) => {
      if (ctx.skipBlock?.(position)) return true;
      const age = cropAge(ctx.bot.blockAt(new Vec3Class(position.x, position.y, position.z)));
      return age !== undefined && age < RIPE_BERRY_AGE;
    },
  };
  const berries = await findBlock(picking, ["sweet_berry_bush"], FOOD_SIGHT);
  if (berries.success) {
    const mined = await mineBlock(picking, ["sweet_berry_bush"], FOOD_SIGHT);
    if (mined.success) {
      await collectItem(ctx, undefined, 8);
    }
    return finalizeFoodGather(ctx, foodBefore, mined, "sweet_berry_bush");
  }

  const foodMobs = ctx.body
    .nearbyEntities(FOOD_SIGHT)
    .filter((e) => FOOD_MOBS.has(e.name.toLowerCase()));
  const animals = foodMobs
    .filter((e) => isHuntable(ctx, e.id) && !isLeftAlone(ctx, e))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_HUNT_CANDIDATES);
  for (const [index, animal] of animals.entries()) {
    const hunted = await huntAnimal(ctx, animal.id);
    if (!hunted.success && ["TARGET_UNREACHABLE", "ENTITY_ESCAPED"].includes(hunted.code))
      leaveAnimal(ctx, animal);
    // One that cannot be reached must not hide the others.
    const tryNext =
      !hunted.success && ["TARGET_UNREACHABLE", "ENTITY_REMOVED"].includes(hunted.code);
    if (tryNext && index < animals.length - 1) continue;
    if (hunted.success) {
      await collectItem(ctx, undefined, 10);
    }
    return finalizeFoodGather(ctx, foodBefore, hunted, animal.name);
  }

  const spared = foodMobs.some((e) => hasNameTag(ctx, e.id))
    ? ". Food animals with a name tag are nearby, and those are never killed"
    : foodMobs.some((e) => isLeftAlone(ctx, e))
      ? ". An animal is near, but you could not get to it just now"
      : "";
  if (foodBefore > 0) {
    return fail(
      "FOOD_NOT_ACQUIRED",
      `Inventory already holds ${foodBefore} food and no new food source was found; not credited as newly gathered (use eatFood to consume)${spared}`,
      0,
      true,
      { noFoodInSight: true },
    );
  }

  return fail(
    "FOOD_NOT_FOUND",
    `No edible berries, food animals, or food items available — not mining wood as food${spared}`,
    0,
    true,
    { noFoodInSight: true },
  );
}

export function finalizeFoodGather(
  ctx: SkillContext,
  foodBefore: number,
  attempt: ActionResult,
  source: string,
): ActionResult {
  const foodAfter = countInventoryFood(ctx);
  const gained = foodAfter - foodBefore;
  if (gained > 0) {
    const data: FoodGatherSuccess = {
      acquired: true,
      foodGained: gained,
      foodCount: foodAfter,
      source,
    };
    return ok(data, attempt.durationMs);
  }
  if (!attempt.success) {
    return attempt;
  }
  return fail(
    "FOOD_NOT_FOUND",
    `Action at '${source}' completed but inventory food did not increase`,
    attempt.durationMs,
    true,
  );
}

async function withMembershipAbort(
  ctx: SkillContext,
  store: CivilizationStore,
  run: (ctx: SkillContext) => Promise<ActionResult>,
): Promise<ActionResult> {
  if (!ctx.citizenId || !store.getCitizen(ctx.citizenId))
    return fail("ACCESS_DENIED", "An authenticated citizen is required", 0, false);
  const abort = new AbortController();
  const relay = () => abort.abort();
  ctx.signal?.addEventListener("abort", relay, { once: true });
  if (ctx.signal?.aborted) abort.abort();
  const unsubscribe = store.onMembershipChange((id) => {
    if (id === ctx.citizenId) abort.abort();
  });
  try {
    if (abort.signal.aborted) return fail("CANCELLED", "Action cancelled", 0, false);
    const result = await run({ ...ctx, signal: abort.signal });
    if (abort.signal.aborted && result.success)
      return fail(
        "CANCELLED",
        "Action cancelled before its result was confirmed",
        result.durationMs,
        false,
      );
    return result;
  } finally {
    unsubscribe();
    ctx.signal?.removeEventListener("abort", relay);
  }
}

async function withScopedGather(
  ctx: SkillContext,
  store: CivilizationStore,
  run: (ctx: SkillContext) => Promise<ActionResult>,
  /** The work is a building for the citizen's group: a chest it places is the group's. */
  forGroup = false,
): Promise<ActionResult> {
  const rawDimension = ctx.bot.game?.dimension;
  if (!ctx.citizenId)
    return fail("ACCESS_DENIED", "Gathering requires an authenticated citizen", 0, false);
  return withMembershipAbort(ctx, store, async (memberCtx) => {
    const dimension = rawDimension?.replace(/^minecraft:/, "");
    const physical = communityPhysicalState(store).forCitizen(ctx.citizenId!);
    const abort = new AbortController();
    const relay = () => abort.abort();
    memberCtx.signal?.addEventListener("abort", relay, { once: true });
    if (memberCtx.signal?.aborted) abort.abort();
    const selectedKeys = new Set<string>();
    const unsubscribe = store.onPhysicalAssetChange((key) => {
      if (selectedKeys.has(key)) abort.abort();
    });
    const permitted = (position: Vec3) => {
      if (
        !dimension ||
        abort.signal.aborted ||
        !store.isOpen() ||
        ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension
      )
        return false;
      try {
        const targetKey = physicalBlockKey(dimension, position);
        const soilKey = physicalBlockKey(dimension, { ...position, y: position.y - 1 });
        selectedKeys.add(targetKey);
        selectedKeys.add(soilKey);
        const protectedRows = store.db
          .prepare(
            "SELECT resource_key FROM physical_assets WHERE resource_key=? OR (resource_key=? AND kind='farm')",
          )
          .all(targetKey, soilKey) as Array<{ resource_key: string }>;
        const accessible = new Set(physical.accessibleAssets().map((asset) => asset.key));
        return protectedRows.every((row) => accessible.has(row.resource_key));
      } catch {
        return false;
      }
    };
    const placementPermitted = (position: Vec3) => {
      if (
        !dimension ||
        abort.signal.aborted ||
        !store.isOpen() ||
        ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension
      )
        return false;
      try {
        // A grant to use an asset does not authorize replacing or obstructing it.
        physical.accessibleAssets();
        const targetKey = physicalBlockKey(dimension, position);
        const soilKey = physicalBlockKey(dimension, { ...position, y: position.y - 1 });
        const there = store.db
          .prepare(
            "SELECT kind, owner_id FROM physical_assets WHERE resource_key=? OR (resource_key=? AND kind='farm')",
          )
          .all(targetKey, soilKey) as Array<{ kind: string; owner_id: string }>;
        // Its own chest or table that is no longer there blocks nothing, so its record goes. Before this key is watched:
        // the change notice would otherwise cancel the work.
        const now = ctx.bot.blockAt(new Vec3Class(position.x, position.y, position.z))?.name;
        const gone =
          (now === "air" || now === "cave_air") &&
          there.every(
            ({ kind, owner_id }) =>
              (kind === "chest" || kind === "crafting_table") && owner_id === ctx.citizenId,
          );
        const free = there.length === 0 || (gone && physical.abandonAsset(targetKey));
        selectedKeys.add(targetKey);
        selectedKeys.add(soilKey);
        return free;
      } catch {
        return false;
      }
    };
    const placedAssets: Array<{ kind: "chest" | "crafting_table"; position: Vec3 }> = [];
    const placedTable = ({ x, y, z }: Vec3) =>
      placedAssets.some(
        ({ kind, position: p }) => kind === "crafting_table" && p.x === x && p.y === y && p.z === z,
      );
    try {
      const result = await run({
        ...memberCtx,
        signal: abort.signal,
        authorizeGatherBlock: permitted,
        authorizePlacement: placementPermitted,
        authorizeCraftingTable:
          memberCtx.authorizeCraftingTable &&
          ((position) => placedTable(position) || memberCtx.authorizeCraftingTable!(position)),
        onBlockPlaced: (name, position) => {
          if (name === "chest" || name === "crafting_table")
            placedAssets.push({ kind: name, position });
        },
      });
      return abort.signal.aborted && result.success
        ? fail("CANCELLED", "Gathering access changed", result.durationMs, false)
        : result;
    } finally {
      unsubscribe();
      memberCtx.signal?.removeEventListener("abort", relay);
      // Registered only now: the change notice would otherwise cancel the work that placed it.
      for (const { kind, position } of placedAssets) {
        try {
          if (dimension)
            physical.registerAsset(kind, dimension, position, forGroup && kind === "chest");
        } catch {
          // Membership changed or the store closed: the block stays unregistered, but for a group building's chest.
          if (forGroup && kind === "chest" && dimension && store.isOpen())
            store.safeWrite("recordGroupChest", () => physical.keepForGroup(dimension, position));
        }
      }
    }
  });
}

/**
 * Several transfers can outlast the claim on a chest. It is renewed at every check, and lost for good once another
 * citizen holds it, so two members never move items in one chest at the same time.
 */
function keepingClaim(ctx: SkillContext, runtime: SettlementRuntime, key: string): SkillContext {
  return {
    ...ctx,
    authorizeContainer: (position) =>
      runtime.claims.tryClaim("container", key, ctx.citizenId!, 30_000) &&
      (ctx.authorizeContainer?.(position) ?? false),
  };
}

async function withScopedContainer(
  ctx: SkillContext,
  store: CivilizationStore,
  chest: Vec3,
  run: (ctx: SkillContext) => Promise<ActionResult>,
  purpose: "communal" | "personal" | "household" = "communal",
): Promise<ActionResult> {
  const rawDimension = ctx.bot.game?.dimension;
  if (!ctx.citizenId || !rawDimension)
    return fail(
      "ACCESS_DENIED",
      "Container access requires a known identity and dimension",
      0,
      false,
    );
  const dimension = rawDimension.replace(/^minecraft:/, "");
  const key = physicalBlockKey(dimension, chest);
  const abort = new AbortController();
  const relay = () => abort.abort();
  ctx.signal?.addEventListener("abort", relay, { once: true });
  if (ctx.signal?.aborted) abort.abort();
  const unsubscribe = store.onPhysicalAssetChange((changed) => {
    if (changed === key) abort.abort();
  });
  const permitted = (position: Vec3) => {
    if (
      abort.signal.aborted ||
      ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension ||
      physicalBlockKey(dimension, position) !== key ||
      !store.isOpen()
    )
      return false;
    try {
      return assertMayUseChest(store, ctx.citizenId, position, purpose, rawDimension).success;
    } catch {
      return false;
    }
  };
  try {
    if (!permitted(chest))
      return fail("ACCESS_DENIED", "Container access is no longer authorized", 0, false);
    const result = await run({ ...ctx, signal: abort.signal, authorizeContainer: permitted });
    return abort.signal.aborted && result.success
      ? fail("CANCELLED", "Container access changed", result.durationMs, false)
      : result;
  } finally {
    unsubscribe();
    ctx.signal?.removeEventListener("abort", relay);
  }
}

async function executeHomeStorage(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  events: EventBus,
  runtime: SettlementRuntime,
  action: "deposit" | "withdraw",
  purpose: "personal" | "household",
): Promise<ActionResult> {
  const work = (storageContext: SkillContext) =>
    purpose === "personal"
      ? executePersonalStorage(
          storageContext,
          store,
          events,
          runtime,
          action,
          plan.item,
          plan.count ?? 1,
        )
      : executeHouseholdStorage(
          storageContext,
          store,
          events,
          runtime,
          action,
          plan.item,
          plan.count ?? 1,
        );
  if (!store.hasCommunities()) return work(ctx);
  const home = scopedHome(store, ctx.citizenId, ctx.bot.game?.dimension);
  const chest = purpose === "personal" ? home?.personalChest : home?.householdChest;
  if (!chest) return fail("ACCESS_DENIED", "No authorized home storage is available", 0, false);
  return withMembershipAbort(ctx, store, (scopedCtx) =>
    withScopedContainer(scopedCtx, store, chest, work, purpose),
  );
}

async function executeScopedFarm(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
): Promise<ActionResult> {
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  const origin = plan.target;
  if (
    !ctx.citizenId ||
    !dimension ||
    !origin ||
    ![origin.x, origin.y, origin.z].every(Number.isFinite) ||
    (plan.count !== undefined && (!Number.isSafeInteger(plan.count) || plan.count < 1))
  ) {
    return fail(
      "INVALID_ARGUMENT",
      "Farm work requires a valid plot, dimension and harvest count",
      0,
      false,
    );
  }
  const physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  const community = physicalScopeOf(store, ctx.citizenId);
  const cells = plotCells(origin, 3);
  const canUse = (cell: Vec3) => {
    if (ctx.signal?.aborted || ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension)
      return false;
    try {
      const key = physicalBlockKey(dimension, cell);
      if (!physical.accessibleAssets().some((asset) => asset.kind === "farm" && asset.key === key))
        return false;
      return Boolean(
        store.db
          .prepare(
            `SELECT 1 FROM physical_assets a WHERE a.resource_key=? AND a.kind='farm' AND
        ((a.community_id=? AND a.owner_id=?) OR EXISTS (SELECT 1 FROM physical_asset_grants g WHERE g.resource_key=a.resource_key AND g.citizen_id=?))`,
          )
          .get(key, community, ctx.citizenId, ctx.citizenId),
      );
    } catch {
      return false;
    }
  };
  if (!cells.every(canUse))
    return fail("ACCESS_DENIED", "The complete farm plot is not authorized", 0, false);
  const claimed: Vec3[] = [];
  try {
    for (const cell of cells) {
      if (!physical.claimBlock(dimension, cell, 300_000))
        return fail("CLAIM_CONFLICT", "The farm plot is busy", 0, true);
      claimed.push(cell);
    }
    return await workFarmPlot(
      { ...ctx, authorizeFarmCell: canUse },
      { origin, size: 3, maxHarvest: plan.count },
    );
  } finally {
    for (const cell of claimed) {
      try {
        physical.releaseBlock(dimension, cell);
      } catch {
        /* Revoked claims expire and are cleaned on reuse. */
      }
    }
  }
}

async function executeScopedFishing(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
): Promise<ActionResult> {
  const rawDimension = ctx.bot.game?.dimension;
  const dimension = rawDimension?.replace(/^minecraft:/, "");
  const origin = plan.target;
  if (
    !ctx.citizenId ||
    !dimension ||
    !origin ||
    ![origin.x, origin.y, origin.z].every(Number.isFinite) ||
    (plan.count !== undefined && (!Number.isSafeInteger(plan.count) || plan.count < 1))
  )
    return fail(
      "INVALID_ARGUMENT",
      "Fishing requires a valid shore, dimension and cast count",
      0,
      false,
    );
  const citizenId = ctx.citizenId;
  const key = physicalBlockKey(dimension, origin);
  const permitted = (stand: Vec3) => {
    if (
      ctx.signal?.aborted ||
      ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension ||
      physicalBlockKey(dimension, stand) !== key
    )
      return false;
    try {
      return scopedFishingSites(store, citizenId, rawDimension).some(
        (site) => physicalBlockKey(dimension, site.origin) === key,
      );
    } catch {
      return false;
    }
  };
  if (!permitted(origin))
    return fail("ACCESS_DENIED", "The selected shore is not authorized", 0, false);
  const physical = communityPhysicalState(store).forCitizen(citizenId);
  if (!physical.claimBlock(dimension, origin, 300_000))
    return fail("CLAIM_CONFLICT", "The selected shore is busy", 0, true);
  const abort = new AbortController();
  const relay = () => abort.abort();
  ctx.signal?.addEventListener("abort", relay, { once: true });
  if (ctx.signal?.aborted) abort.abort();
  const unsubscribe = store.onPhysicalAssetChange((changed) => {
    if (changed === key) abort.abort();
  });
  try {
    const result = await fishAtShore(
      { ...ctx, signal: abort.signal, authorizeFishingSite: permitted },
      { searchOrigin: origin, searchRadius: 1, casts: plan.count, depositCaught: false },
    );
    return abort.signal.aborted && result.success
      ? fail("CANCELLED", "Fishing access changed", result.durationMs, false)
      : result;
  } finally {
    unsubscribe();
    ctx.signal?.removeEventListener("abort", relay);
    try {
      physical.releaseBlock(dimension, origin);
    } catch {
      /* Revoked claims are cleaned on reuse. */
    }
  }
}

async function executeScopedMining(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
): Promise<ActionResult> {
  const rawDimension = ctx.bot.game?.dimension;
  const dimension = rawDimension?.replace(/^minecraft:/, "");
  const origin = plan.target;
  if (
    !ctx.citizenId ||
    !dimension ||
    !plan.item ||
    !origin ||
    ![origin.x, origin.y, origin.z].every(Number.isFinite) ||
    (plan.count !== undefined && (!Number.isSafeInteger(plan.count) || plan.count < 1))
  )
    return fail(
      "INVALID_ARGUMENT",
      "Mining requires a valid resource, block, dimension and count",
      0,
      false,
    );
  const citizenId = ctx.citizenId;
  const key = physicalBlockKey(dimension, origin);
  const permitted = (position: Vec3) => {
    if (
      ctx.signal?.aborted ||
      ctx.bot.game?.dimension?.replace(/^minecraft:/, "") !== dimension ||
      physicalBlockKey(dimension, position) !== key
    )
      return false;
    try {
      return scopedMiningSites(store, citizenId, rawDimension).some(
        (site) => physicalBlockKey(dimension, site.origin) === key,
      );
    } catch {
      return false;
    }
  };
  if (!permitted(origin))
    return fail("ACCESS_DENIED", "The selected ore block is not authorized", 0, false);
  const physical = communityPhysicalState(store).forCitizen(citizenId);
  if (!physical.claimBlock(dimension, origin, 300_000))
    return fail("CLAIM_CONFLICT", "The selected ore block is busy", 0, true);
  const abort = new AbortController();
  const relay = () => abort.abort();
  ctx.signal?.addEventListener("abort", relay, { once: true });
  if (ctx.signal?.aborted) abort.abort();
  const unsubscribe = store.onPhysicalAssetChange((changed) => {
    if (changed === key) abort.abort();
  });
  try {
    const scopedCtx = {
      ...ctx,
      signal: abort.signal,
      skipBlock: (position: Vec3) => Boolean(ctx.skipBlock?.(position)) || !permitted(position),
    };
    const result = await mineKnownOre(scopedCtx, {
      searchOrigin: origin,
      searchRadius: 1,
      resource: plan.item,
      amount: plan.count,
      allowToolCreation: false,
    });
    return abort.signal.aborted && result.success
      ? fail("CANCELLED", "Mining access changed", result.durationMs, false)
      : result;
  } finally {
    unsubscribe();
    ctx.signal?.removeEventListener("abort", relay);
    try {
      physical.releaseBlock(dimension, origin);
    } catch {
      /* Revoked claims are cleaned on reuse. */
    }
  }
}

/**
 * One step of the shelter a community citizen chose to build. Missing material is fetched or
 * crafted by the citizen's own body, from whatever wood grows nearby, as the solo build does.
 */
async function buildScopedShelter(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  events: EventBus,
  forGroup = false,
): Promise<ActionResult> {
  const result = await executeConstruction(
    ctx,
    { ...plan, item: BASIC_SHELTER_ID, target: undefined },
    store,
    runtime,
    events,
    true,
    forGroup,
  );
  if (result.success || result.details?.nextTask !== "obtain_item" || ctx.signal?.aborted)
    return result;
  const { item, count } = result.details as { item: string; count?: number };
  const held = () => JSON.stringify(Object.entries(heldCounts(ctx)).sort());
  const before = held();
  const obtained = await procureShelterItem(ctx, plan, store, events, item, count ?? 1);
  if (!obtained.success) return obtained;
  // Gathering, crafting and setting down a table all change what is held; a step that changed nothing got nowhere.
  return ok({ complete: false, obtained: item, gained: held() !== before }, obtained.durationMs);
}

/** One step of a shelter this citizen chose to build for its community. Only that choice makes a building the group's. */
async function buildForCommunity(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  events: EventBus,
): Promise<ActionResult> {
  if (!store.groupBuildingsEnabled())
    return fail("UNSUPPORTED_ACTION", "Buildings for a community are not available", 0, false);
  if (!ctx.citizenId || !store.getCommunityDirectory().communityOf(ctx.citizenId))
    return fail("ACCESS_DENIED", "Only a member of a community can build for it", 0, false);
  return (
    (await getClearOfDanger(ctx)) ??
    withScopedGather(
      ctx,
      store,
      (scopedCtx) => buildScopedShelter(scopedCtx, plan, store, runtime, events, true),
      true,
    )
  );
}

async function procureShelterItem(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  events: EventBus,
  item: string,
  count: number,
): Promise<ActionResult> {
  if (item.endsWith("_planks")) return topUpPlanks(ctx, count);
  if (STONE_ITEMS.has(item)) return gatherByTask(ctx, "mine_stone");
  const planksFor = item.endsWith("_door") ? 6 : item === "chest" ? 8 : 4;
  const plank = mostHeldPlank(heldCounts(ctx));
  const worksite = () =>
    executeScopedCraft(ctx, { ...plan, task: "craft_table", forCrafting: true }, store, events);
  if (item === "crafting_table") {
    if (plank.count < planksFor) return topUpPlanks(ctx, planksFor - plank.count);
    return craftItem(ctx, item, 1);
  }
  if (plank.count < planksFor) return topUpPlanks(ctx, planksFor - plank.count);
  // Door and chest need a table this citizen may use: walk to its own before making another.
  const crafting = scopedCraftingContext(ctx, store);
  if (!crafting) return fail("ACCESS_DENIED", "Crafting requires a known citizen", 0, false);
  const own = await reachOwnTable(crafting, store);
  if (own && !own.success) return own;
  if (!own) {
    if (!heldCounts(ctx).crafting_table) {
      if (plank.count < 4) return topUpPlanks(ctx, 4 - plank.count);
      return craftItem(ctx, "crafting_table", 1);
    }
    return worksite();
  }
  const wanted = item.endsWith("_door") ? plank.name.replace("_planks", "_door") : item;
  return craftItem(crafting, wanted, 1);
}

/** Planks from whatever wood the citizen holds, gathering logs first when it holds too few. */
async function topUpPlanks(ctx: SkillContext, count: number): Promise<ActionResult> {
  const bestLog = () =>
    Object.entries(heldCounts(ctx))
      .filter(([name]) => plankForLog(name))
      .sort((a, b) => b[1] - a[1])[0];
  const wanted = Math.ceil(count / 4);
  let log = bestLog();
  if (!log || log[1] < wanted) {
    const gathered = await gatherWood(ctx, wanted - (log?.[1] ?? 0));
    log = bestLog();
    if (!log) return gathered;
  }
  return craftItem(ctx, plankForLog(log[0])!, Math.min(count, log[1] * 4));
}

/** The context in which only this citizen's or its community's crafting tables may be used. */
function scopedCraftingContext(
  ctx: SkillContext,
  store: CivilizationStore,
): SkillContext | undefined {
  if (!ctx.citizenId) return undefined;
  let physical: ReturnType<ReturnType<typeof communityPhysicalState>["forCitizen"]>;
  try {
    physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  } catch {
    return undefined;
  }
  const rawDimension = ctx.bot.game?.dimension;
  return {
    ...ctx,
    authorizeCraftingTable: (position) => {
      if (
        !store.isOpen() ||
        typeof rawDimension !== "string" ||
        !rawDimension.trim() ||
        ctx.bot.game?.dimension !== rawDimension
      )
        return false;
      try {
        const key = physicalBlockKey(rawDimension.replace(/^minecraft:/, ""), position);
        return physical
          .accessibleAssets()
          .some((asset) => asset.kind === "crafting_table" && asset.key === key);
      } catch {
        return false;
      }
    },
  };
}

/** How far a citizen walks back to a table it already has before making another. */
const MAX_TABLE_WALK = 64;

/**
 * A table this citizen may use, walking to it when it is out of crafting range. Undefined means
 * none can be reached; a failure means the walk is not finished yet.
 */
async function reachOwnTable(
  ctx: SkillContext,
  store: CivilizationStore,
): Promise<ActionResult | undefined> {
  const inRange = async () =>
    (
      await findBlock(
        ctx,
        ["crafting_table"],
        24,
        (position) => !ctx.authorizeCraftingTable?.(position),
      )
    ).success;
  if (await inRange()) return ok({ item: "crafting_table" }, 0);
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  const here = ctx.body.position();
  if (!dimension || !here || !ctx.citizenId) return undefined;
  const distance = (p: Vec3, from: Vec3) => Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z);
  const tables = communityPhysicalState(store)
    .forCitizen(ctx.citizenId)
    .accessibleAssets()
    .filter((asset) => asset.kind === "crafting_table")
    .map((asset) => JSON.parse(asset.key) as [string, number, number, number])
    .filter(([where]) => where === dimension)
    .map(([, x, y, z]) => ({ x, y, z }))
    .filter((table) => distance(table, here) <= MAX_TABLE_WALK)
    .sort((a, b) => distance(a, here) - distance(b, here));
  for (const table of tables) {
    const block = () => ctx.bot.blockAt(new Vec3Class(table.x, table.y, table.z));
    // Gone is known only where the world is loaded.
    if (block() && block()!.name !== "crafting_table") continue;
    const from = ctx.body.position() ?? here;
    const walked = await navigationBackend().navigateToInteractWithBlock(ctx.bot, table, {
      timeoutMs: ctx.timeoutMs ?? 18_000,
      signal: ctx.signal,
    });
    if (await inRange()) return ok({ item: "crafting_table" }, walked.durationMs);
    if (ctx.signal?.aborted)
      return fail("CANCELLED", "Walking to a crafting table cancelled", walked.durationMs, false);
    const now = ctx.body.position() ?? from;
    if (distance(table, from) - distance(table, now) >= 4)
      return fail("TIMEOUT", "Still walking to my crafting table", walked.durationMs, true);
  }
  return undefined;
}

async function executeConstruction(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  events: EventBus,
  shelter = false,
  forGroup = false,
): Promise<ActionResult> {
  if (plan.goal === "contribute_to_project" && !store.hasCommunities())
    return fail(
      "ACCESS_DENIED",
      "A community project and authenticated membership are required",
      0,
      false,
    );
  let constructionRuntime = runtime;
  let physical: ReturnType<ReturnType<typeof communityPhysicalState>["forCitizen"]> | undefined;
  let otherProject: OwnedProject | undefined;
  if (store.hasScopedOwnership()) {
    if (!ctx.citizenId)
      return fail("ACCESS_DENIED", "Construction requires an authenticated citizen", 0, false);
    try {
      physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
      const communityId = physicalScopeOf(store, ctx.citizenId);
      constructionRuntime = runtime.forCitizen(
        JSON.stringify([
          communityId,
          ctx.citizenId,
          store.membershipRevision(ctx.citizenId),
          ...(forGroup ? ["group"] : []),
        ]),
      );
      const other = physical.loadConstructionProject(!forGroup);
      if (other) otherProject = JSON.parse(other) as OwnedProject;
      const saved = physical.loadConstructionProject(forGroup);
      const project = saved ? (JSON.parse(saved) as OwnedProject) : undefined;
      if (
        shelter &&
        project &&
        project.blueprintId !== BASIC_SHELTER_ID &&
        project.status !== "COMPLETED" &&
        project.status !== "FAILED"
      )
        return fail(
          "CLAIM_CONFLICT",
          "An active construction project must be resolved before starting a shelter",
          0,
          false,
        );
      if (plan.goal === "contribute_to_project") {
        if (!mayContribute(project, ctx.citizenId))
          return fail(
            "ACCESS_DENIED",
            "No authorized active community project is assigned to this citizen",
            0,
            false,
          );
        constructionRuntime.project = project;
        plan = { ...plan, item: project.blueprintId, target: project.site };
      } else if (!constructionRuntime.project && project) {
        constructionRuntime.project = project;
      }
    } catch {
      return fail("ACCESS_DENIED", "Construction is not authorized for this citizen", 0, false);
    }
  }
  // A torch needs coal, so a shelter started without one is planned without the optional light.
  const unlit = shelter && !ctx.bot.inventory.items().some((i) => i.name === "torch");
  return executeBuildStructurePlan({
    ctx,
    plan,
    // Only the chest of a building for the group is shared, so it is given no table that others could not use.
    extras: forGroup
      ? ["chest", ...(unlit ? [] : (["lighting"] as const))]
      : unlit
        ? ["chest", "crafting_table"]
        : undefined,
    otherProject,
    runtime: constructionRuntime,
    persist: (project) => {
      if (ctx.signal?.aborted) return { ok: false, reason: "cancelled" };
      if (!store.isOpen()) return { ok: false, reason: "store_closed" };
      // Said once, when a community's structure is first recorded as verified complete.
      const announce =
        physical !== undefined && project.status === "COMPLETED" && !project.completionAnnounced;
      const write = store.safeWrite("saveSettlement:structureProject", () => {
        if (physical) {
          physical.saveConstructionProject(
            JSON.stringify(announce ? { ...project, completionAnnounced: true } : project),
            forGroup,
          );
          return;
        }
        const settlement = store.getSettlement();
        settlement.projectJson = JSON.stringify(project);
        if (project.site) settlement.origin = project.site;
        store.saveSettlement(settlement);
      });
      if (write.ok && announce) {
        project.completionAnnounced = true;
        events.emit(
          createEvent(
            "ConstructionCompleted",
            {
              blueprint: project.blueprintId,
              persisted: true,
              // The project is its owner's; nobody else is told by the world.
              visibility: { class: "actor_private" },
            },
            ctx.citizenId,
          ),
        );
      }
      return write.ok ? { ok: true } : { ok: false, reason: write.reason };
    },
  });
}

async function executeScopedCraft(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  events: EventBus,
  requestedItem?: string,
  amount = 1,
): Promise<ActionResult> {
  if (!ctx.citizenId)
    return fail("ACCESS_DENIED", "Crafting requires an authenticated citizen", 0, false);
  let physical: ReturnType<ReturnType<typeof communityPhysicalState>["forCitizen"]>;
  try {
    physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  } catch {
    return fail("ACCESS_DENIED", "Crafting requires a known citizen", 0, false);
  }
  const scopedContext = scopedCraftingContext(ctx, store)!;
  // Before anything is gathered or a table set down for it.
  if (requestedItem && !minecraftKnowledge().getItem(requestedItem))
    return fail("UNKNOWN_ITEM", `Unknown item ${requestedItem}`, 0, false, { item: requestedItem });
  const target =
    requestedItem ?? (plan.task === "craft_table" ? "crafting_table" : bestCraftTarget(ctx));
  if (!target)
    return fail(
      "INVALID_ARGUMENT",
      "You already carry a pickaxe, an axe and a sword. Name the item to make; tools of stone take cobblestone",
      0,
      false,
    );
  if (
    requestedItem &&
    ctx.bot.inventory
      .items()
      .filter((item) => item.name === target)
      .reduce((sum, item) => sum + item.count, 0) >= amount
  ) {
    return ok({ item: target, count: amount }, 0);
  }
  // A table this citizen may use, walked to if need be. A neighbour's nearer one must not hide it.
  // A table that was itself chosen is crafted, whatever else stands nearby.
  const forCrafting = target !== "crafting_table" || plan.forCrafting === true;
  const own = forCrafting ? await reachOwnTable(scopedContext, store) : undefined;
  if (own && !own.success) return own;
  if (target === "crafting_table" && own) return ok({ item: target, count: 1 }, own.durationMs);
  if (target !== "crafting_table" && !own) {
    const created = await executeScopedCraft(
      ctx,
      { ...plan, task: "craft_table", forCrafting: true },
      store,
      events,
    );
    if (!created.success) return created;
    if (!(await reachOwnTable(scopedContext, store))?.success) {
      return fail("ACCESS_DENIED", "The available crafting table is not authorized", 0, false);
    }
  }
  const obtained = await withScopedGather(scopedContext, store, (gatherContext) =>
    obtainItem(gatherContext, target, amount),
  );
  if (!obtained.success || target !== "crafting_table") return obtained;
  // It is in hand; set it down only when there is none to craft at.
  const nearby = await findBlock(
    scopedContext,
    ["crafting_table"],
    24,
    (position) => !scopedContext.authorizeCraftingTable?.(position),
  );
  if (nearby.success) return obtained;
  const dimension = ctx.bot.game?.dimension;
  if (typeof dimension !== "string" || !dimension.trim())
    return fail("ACCESS_DENIED", "Workstation placement requires a known dimension", 0, false);
  let pos = ctx.body.position();
  if (!pos) return fail("NOT_CONNECTED", "No position to place workstation", 0, true);
  const intent: PlacementIntent = {
    purpose: "temporary_worksite",
    item: "crafting_table",
    temporary: true,
    cleanupPolicy: "pickup_when_idle",
  };
  // Its own planned shelter and the one it plans for its group: a table stands in the way of either.
  const footprints = plannedFootprints(physical);
  const inPlans = (x: number, z: number) => footprints.some((plan) => plan.covers(x, z));
  const planned = footprints.find((plan) => plan.covers(Math.floor(pos!.x), Math.floor(pos!.z)));
  const beside = [
    { x: 1, z: 0 },
    { x: -1, z: 0 },
    { x: 0, z: 1 },
    { x: 0, z: -1 },
  ];
  if (planned) {
    const walked = await navigationBackend().navigateToPosition(ctx.bot, planned.outside, {
      range: 0.5,
      timeoutMs: ctx.timeoutMs ?? 18_000,
      signal: ctx.signal,
    });
    pos = ctx.body.position() ?? pos;
    const { x, z } = { x: Math.floor(pos.x), z: Math.floor(pos.z) };
    if (beside.every((offset) => inPlans(x + offset.x, z + offset.z)))
      return fail(
        "PATH_BLOCKED",
        "Inside my planned shelter with no room for a crafting table, and could not step out",
        walked.durationMs,
        false,
      );
  }
  for (const offset of beside) {
    if (inPlans(Math.floor(pos.x) + offset.x, Math.floor(pos.z) + offset.z)) continue;
    // One down as well: on top of a rise there is nothing under the cells beside it.
    for (const dy of [0, 1, -1]) {
      const dest = {
        x: Math.floor(pos.x) + offset.x,
        y: Math.floor(pos.y) + dy,
        z: Math.floor(pos.z) + offset.z,
      };
      const placed = await withScopedGather(ctx, store, (placementCtx) =>
        placeBlock(placementCtx, "crafting_table", dest, intent),
      );
      if (ctx.signal?.aborted)
        return fail("CANCELLED", "Workstation placement cancelled", placed.durationMs, false);
      if (!placed.success) continue;
      let recorded = false;
      try {
        const where = dimension.replace(/^minecraft:/, "");
        // Placing it has already recorded it, unless the citizen's membership changed meanwhile.
        recorded =
          physical.registerAsset("crafting_table", where, dest) ||
          physical
            .accessibleAssets()
            .some(
              (asset) =>
                asset.kind === "crafting_table" && asset.key === physicalBlockKey(where, dest),
            );
      } catch {
        return fail(
          "ACCESS_DENIED",
          "Membership changed before workstation registration",
          placed.durationMs,
          false,
        );
      }
      if (!recorded)
        return fail(
          "VERIFY_FAILED",
          "Placed workstation ownership could not be recorded",
          placed.durationMs,
          false,
        );
      events.emit(
        createEvent(
          "WorkstationCreated",
          { kind: "crafting_table", position: dest, visibility: { class: "actor_private" } },
          ctx.citizenId,
        ),
      );
      return placed;
    }
  }
  return fail("PURPOSELESS_PLACEMENT", "No valid workstation placement context nearby", 0, true);
}

/**
 * The columns of the structure this citizen has planned and not yet finished, its doorstep
 * included, and a spot clear of them.
 */
function plannedFootprint(
  saved: string | undefined,
): { covers: (x: number, z: number) => boolean; outside: Vec3 } | undefined {
  const project = saved ? (JSON.parse(saved) as Partial<SettlementProject>) : undefined;
  const blueprint = project?.blueprintId ? getBlueprint(project.blueprintId) : undefined;
  const site = project?.site;
  if (!blueprint || !site || project.status === "COMPLETED" || project.status === "FAILED")
    return undefined;
  const size = rotatedFootprint(blueprint.footprint, project.facing ?? "south");
  const doorstep = { x: site.x + Math.floor(size.width / 2), z: site.z - 1 };
  return {
    covers: (x, z) =>
      (x >= site.x && x < site.x + size.width && z >= site.z && z < site.z + size.depth) ||
      (x === doorstep.x && z === doorstep.z),
    outside: { x: site.x - 2, y: site.y, z: site.z + 1 },
  };
}

/** Its own planned shelter and the one it plans for its group, as far as they are not finished. */
const plannedFootprints = (physical: {
  loadConstructionProject: (forGroup?: boolean) => string | undefined;
}) =>
  [false, true]
    .map((forGroup) => plannedFootprint(physical.loadConstructionProject(forGroup)))
    .filter((footprint) => footprint !== undefined);

/** Whether something put down there would stand in the way of what this citizen is still building. */
function inPlannedBuildings(ctx: SkillContext, store: CivilizationStore): (cell: Vec3) => boolean {
  if (!ctx.citizenId || !store.hasScopedOwnership()) return () => false;
  try {
    const plans = plannedFootprints(communityPhysicalState(store).forCitizen(ctx.citizenId));
    return ({ x, z }) => plans.some((plan) => plan.covers(x, z));
  } catch {
    return () => false; // No scope of its own: placing is refused as well.
  }
}

/**
 * What a named item needs that no recipe gives and no digging finds: seeds come from grass, and a bed's wool from sheep.
 * Undefined when nothing of the kind is missing.
 */
async function gatherUncraftable(
  ctx: SkillContext,
  store: CivilizationStore,
  item: string,
  total: number,
): Promise<ActionResult | undefined> {
  const run = (work: (scoped: SkillContext) => Promise<ActionResult>) =>
    store.hasScopedOwnership() ? withScopedGather(ctx, store, work) : work(ctx);
  const held = heldCounts(ctx);
  if (item === "wheat_seeds") return run(gatherSeeds);
  const bed = item.endsWith("_bed");
  const wool = bed ? item.replace(/_bed$/, "_wool") : item;
  if (!wool.endsWith("_wool")) return undefined;
  const wanted = bed ? 3 * (total - (held[item] ?? 0)) : total;
  // Four string make a wool, and a bed of another colour can be dyed: a citizen holding those crafts.
  if ((held[wool] ?? 0) >= wanted || (held.string ?? 0) >= 4) return undefined;
  if (bed && (held.white_bed ?? 0) > 0 && item !== "white_bed") return undefined;
  return run((scoped) => gatherWool(scoped, wool, wanted));
}

async function bootstrapTools(ctx: SkillContext): Promise<ActionResult> {
  const count = (name: string) =>
    ctx.bot.inventory
      .items()
      .filter((i) => i.name === name)
      .reduce((s, i) => s + i.count, 0);
  const has = (names: string[]) => ctx.bot.inventory.items().some((i) => names.includes(i.name));

  if (has(LOG_BLOCK_NAMES.map((n) => n)) || has(["oak_log", "birch_log", "spruce_log"])) {
    const log = ctx.bot.inventory.items().find((i) => i.name.endsWith("_log"));
    if (log && WOOD_PLANKS.reduce((sum, name) => sum + count(name), 0) < 8) {
      const plankName = log.name.replace("_log", "_planks");
      const crafted = await craftItem(ctx, plankName, 1);
      if (!crafted.success) return crafted;
    }
  }

  if (!has(["crafting_table"]) && WOOD_PLANKS.some((p) => count(p) >= 4)) {
    const table = await craftItem(ctx, "crafting_table", 1);
    if (table.success) {
      const pos = ctx.body.position();
      if (pos) {
        await placeBlock(ctx, "crafting_table", {
          x: Math.floor(pos.x) + 1,
          y: Math.floor(pos.y),
          z: Math.floor(pos.z),
        });
      }
    }
  }

  if (WOOD_PLANKS.some((p) => count(p) >= 2) && count("stick") < 4) {
    const sticks = await craftItem(ctx, "stick", 1);
    if (!sticks.success && sticks.code !== "NO_RECIPE") return sticks;
  }

  if (!has(PICKAXES) && count("stick") >= 2 && WOOD_PLANKS.some((p) => count(p) >= 3)) {
    return craftItem(ctx, "wooden_pickaxe", 1);
  }
  if (
    has(["cobblestone"]) &&
    count("cobblestone") >= 3 &&
    count("stick") >= 2 &&
    !has(["stone_pickaxe", "iron_pickaxe"])
  ) {
    return craftItem(ctx, "stone_pickaxe", 1);
  }
  if (has(PICKAXES)) {
    return { success: true, data: { item: "already_equipped" }, durationMs: 0 };
  }
  // Wood towards a tool is a step: no tool was made.
  const wood = await gatherWood(ctx);
  return wood.success
    ? ok({ ...(wood.data as object | undefined), unfinished: true }, wood.durationMs)
    : wood;
}

/** Into its own finished shelter. */
async function goHome(ctx: SkillContext, store: CivilizationStore): Promise<ActionResult> {
  const saved =
    ctx.citizenId && store.hasScopedOwnership()
      ? communityPhysicalState(store).forCitizen(ctx.citizenId).loadConstructionProject()
      : undefined;
  const project = saved ? (JSON.parse(saved) as BuildStructureProject) : undefined;
  if (!hasFinishedShelter(project) || !project?.session)
    return fail("HOME_MISSING", "You have no finished shelter of your own", 0, false);
  const { origin } = project.session;
  const notThere = origin && (await walkBackTo(ctx, origin, "shelter"));
  return notThere ?? enterBuiltShelter(ctx, project.session);
}

/** The item a name means. "Planks" of no wood in particular are made of the wood it holds. */
function plankOfHeldWood(ctx: SkillContext, name: string): string {
  const item = minecraftKnowledge().normalizeItemName(name);
  if (item !== "oak_planks" || /oak/i.test(name)) return item;
  const held = heldCounts(ctx);
  const logs = Object.keys(held).filter((log) => plankForLog(log));
  const most = logs.sort((a, b) => held[b]! - held[a]!)[0];
  return most ? plankForLog(most)! : item;
}

function heldCounts(ctx: SkillContext): Record<string, number> {
  const held: Record<string, number> = {};
  for (const item of ctx.bot.inventory.items()) {
    held[item.name] = (held[item.name] ?? 0) + item.count;
  }
  return held;
}

/** Doors the citizen can craft from planks and open by hand. */
function isWoodenDoor(name: string): boolean {
  return WOOD_PLANKS.some((plank) => name === plank.replace("_planks", "_door"));
}

/**
 * Any plank satisfies a planned plank cell and any wooden door the door cell, so the shelter can be
 * built from whatever wood grows nearby. The torch cell also counts when it holds the plank stand-in
 * that is placed without a torch.
 */
function shelterCellMatches(actual: string, planned: string): boolean {
  if (actual === planned) return true;
  if (planned.endsWith("_planks")) return actual.endsWith("_planks");
  if (planned.endsWith("_door")) return isWoodenDoor(actual);
  if (planned === "torch") return actual === "wall_torch" || actual.endsWith("_planks");
  return false;
}

/** The plank type held in the largest number; door, chest and table recipes need one type. */
function mostHeldPlank(held: Record<string, number>): { name: string; count: number } {
  return WOOD_PLANKS.reduce(
    (best, name) => ((held[name] ?? 0) > best.count ? { name, count: held[name] ?? 0 } : best),
    { name: "oak_planks", count: 0 },
  );
}

/** Craft planks from a held log (preferring the most held plank type), else gather wood. */
async function topUpShelterWood(ctx: SkillContext): Promise<ActionResult> {
  const preferred = mostHeldPlank(heldCounts(ctx)).name;
  const logs = ctx.bot.inventory.items().filter((i) => i.name.endsWith("_log"));
  const log = logs.find((i) => i.name.replace("_log", "_planks") === preferred) ?? logs[0];
  if (log) return craftItem(ctx, log.name.replace("_log", "_planks"), 1);
  return gatherWood(ctx);
}

/**
 * Door and chest recipes need a placed crafting table. When none is nearby, take one step towards
 * it: top up wood, craft the table, or place it just outside the walls. The blueprint's own table
 * cell is not used early because a table there leaves the door without an open side.
 * Returns undefined once a table is reachable.
 */
async function ensureShelterWorktable(
  ctx: SkillContext,
  hut: ReturnType<typeof starterHut>,
  origin: Vec3,
): Promise<ActionResult | undefined> {
  if ((await findBlock(ctx, ["crafting_table"], 24)).success) return undefined;
  const held = heldCounts(ctx);
  if (!held.crafting_table) {
    if (mostHeldPlank(held).count < 4) return topUpShelterWood(ctx);
    return craftItem(ctx, "crafting_table", 1);
  }
  const here = ctx.body.position() ?? origin;
  const cells = worldBlocks(hut, origin).map((entry) => entry.position);
  const xs = cells.map((c) => c.x);
  const zs = cells.map((c) => c.z);
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)];
  const [minZ, maxZ] = [Math.min(...zs), Math.max(...zs)];
  const door = hut.blocks.find((b) => b.block.endsWith("_door"));
  const spots: Vec3[] = [];
  const blockAt = (p: Vec3) => ctx.bot.blockAt(new Vec3Class(p.x, p.y, p.z));
  for (let x = minX - 2; x <= maxX + 2; x += 1) {
    for (let z = minZ - 2; z <= maxZ + 2; z += 1) {
      if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) continue;
      // Keep the approach in front of the door clear.
      if (door && x === origin.x + door.dx && z < minZ) continue;
      for (const y of [origin.y, origin.y - 1, origin.y + 1]) {
        const name = blockAt({ x, y, z })?.name;
        if (name !== "air" && name !== "cave_air" && !GROUND_COVER.includes(name ?? "")) continue;
        if (blockAt({ x, y: y - 1, z })?.boundingBox !== "block") continue;
        spots.push({ x, y, z });
      }
    }
  }
  const distance = (p: Vec3) => Math.hypot(p.x - here.x, p.y - here.y, p.z - here.z);
  // Not the citizen's own cell.
  const spot = spots.filter((p) => distance(p) >= 1.5).sort((a, b) => distance(a) - distance(b))[0];
  if (!spot)
    return fail("PLACE_FAILED", "No cell beside the shelter for a crafting table", 0, true);
  return placeBlock(ctx, "crafting_table", spot, { purpose: "temporary_worksite" });
}

async function buildShelter(ctx: SkillContext, store: CivilizationStore): Promise<ActionResult> {
  if (!store.isOpen()) {
    return fail("DATABASE_ERROR", "Store closed before shelter build", 0, true);
  }
  const settlement = store.getSettlement();
  const held = heldCounts(ctx);
  const hut = starterHut(held);
  let origin = settlement.origin;
  if (!origin) {
    const pos = ctx.body.position();
    if (!pos) {
      return {
        success: false,
        code: "NOT_CONNECTED",
        error: "No position for shelter origin",
        durationMs: 0,
        retryable: true,
      };
    }
    const site = chooseShelterSite({
      from: pos,
      getBlock: (block) =>
        ctx.bot.blockAt(
          new Vec3Class(Math.floor(block.x), Math.floor(block.y), Math.floor(block.z)),
        )?.name,
      isReachable: (candidate) =>
        navigationBackend().probeReachability(ctx.bot, candidate).reachable,
    });
    if (!site.ok) {
      return fail("SITE_UNSUITABLE", site.reason, 0, true);
    }
    origin = site.origin;
    settlement.origin = origin;
    settlement.construction = {
      blueprintId: hut.id,
      startedAt: new Date().toISOString(),
      totalBlocks: hut.blocks.length,
      placedBlocks: 0,
      complete: false,
    };
    const originWrite = store.safeWrite("saveSettlement:origin", () =>
      store.saveSettlement(settlement),
    );
    if (!originWrite.ok) {
      return fail(
        "DATABASE_ERROR",
        originWrite.reason === "closed"
          ? "Store closed while saving shelter origin"
          : `Unexpected DB error while saving shelter origin: ${originWrite.error instanceof Error ? originWrite.error.message : String(originWrite.error)}`,
        0,
        originWrite.reason === "closed",
      );
    }
    ctx.events?.emit(
      createEvent("ConstructionStarted", { origin, blueprint: hut.id }, ctx.citizenId),
    );
  }

  const plankCount = ctx.bot.inventory
    .items()
    .filter((i) => i.name.endsWith("_planks"))
    .reduce((s, i) => s + i.count, 0);

  const bot = ctx.bot;
  const next = nextUnplaced(hut, origin, (position, block) => {
    const found = bot.blockAt(
      new Vec3Class(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)),
    );
    return Boolean(found && shelterCellMatches(found.name, block));
  });

  if (!next) {
    settlement.shelterComplete = true;
    settlement.housingCapacity = 5;
    if (settlement.construction) {
      settlement.construction.complete = true;
      settlement.construction.placedBlocks = hut.blocks.length;
    }
    const completeWrite = store.safeWrite("saveSettlement:complete", () =>
      store.saveSettlement(settlement),
    );
    if (!completeWrite.ok) {
      return ok(
        {
          complete: true,
          persisted: false,
          persistReason: completeWrite.reason,
        },
        0,
      );
    }
    ctx.events?.emit(
      createEvent("ConstructionCompleted", { blueprint: hut.id, persisted: true }, ctx.citizenId),
    );
    return { success: true, data: { complete: true, persisted: true }, durationMs: 0 };
  }

  // Top up wood only when the next block cannot be placed from what is held (#111), not at a
  // fixed 8 planks: a citizen holding 6 planks keeps placing instead of leaving to gather.
  const holds = (name: string) => ctx.bot.inventory.items().some((i) => i.name === name);
  const canCraftTorch = (holds("coal") || holds("charcoal")) && holds("stick");
  const needed =
    next.block === "torch" && !holds("torch") && !canCraftTorch
      ? 1
      : planksNeededForNext(next.block, holds);
  // Chest and table recipes need that many planks of a single type; a placed cell takes any.
  const usable = needed > 1 ? mostHeldPlank(heldCounts(ctx)).count : plankCount;
  if (usable < needed) return topUpShelterWood(ctx);

  let itemName = next.block;
  if (itemName.endsWith("_door")) {
    const door = ctx.bot.inventory.items().find((i) => isWoodenDoor(i.name));
    if (!door) {
      const plank = mostHeldPlank(heldCounts(ctx));
      if (plank.count < 6) return topUpShelterWood(ctx);
      const table = await ensureShelterWorktable(ctx, hut, origin);
      if (table) return table;
      return craftItem(ctx, plank.name.replace("_planks", "_door"), 1);
    }
    itemName = door.name;
  }
  if (itemName === "torch" && !holds("torch")) {
    if (canCraftTorch) {
      const crafted = await craftItem(ctx, "torch", 1);
      if (!crafted.success) {
        return placeBlock(ctx, heldPlank(held), next.position);
      }
    } else {
      return placeBlock(ctx, heldPlank(held), {
        x: next.position.x,
        y: next.position.y,
        z: next.position.z,
      });
    }
  }
  if (itemName === "chest" && !holds("chest")) {
    const table = await ensureShelterWorktable(ctx, hut, origin);
    if (table) return table;
    const crafted = await craftItem(ctx, "chest", 1);
    if (!crafted.success) return crafted;
  }
  if (itemName === "crafting_table" && !holds("crafting_table")) {
    const crafted = await craftItem(ctx, "crafting_table", 1);
    if (!crafted.success) return crafted;
  }

  const placed = await placeBlock(ctx, itemName, next.position, { purpose: "shelter_blueprint" });
  if (placed.success) {
    const durable = persistConstructionProgress(store, ctx.events, ctx.citizenId, () => {
      const current = store.getSettlement();
      if (!current.construction) return undefined;
      current.construction.placedBlocks = worldBlocks(hut, origin).filter((entry) => {
        const found = bot.blockAt(
          new Vec3Class(
            Math.floor(entry.position.x),
            Math.floor(entry.position.y),
            Math.floor(entry.position.z),
          ),
        );
        return Boolean(found && shelterCellMatches(found.name, entry.block));
      }).length;
      store.saveSettlement(current);
      return { placed: current.construction.placedBlocks, total: current.construction.totalBlocks };
    });
    if (!durable.persisted) {
      return ok(
        {
          ...(typeof placed.data === "object" && placed.data ? placed.data : {}),
          persisted: false,
        },
        placed.durationMs,
      );
    }
  }
  return placed;
}

/**
 * Persist construction progress, then announce only if the write succeeded.
 * Physical placement may still be successful when this returns persisted=false.
 */
export function persistConstructionProgress(
  store: CivilizationStore,
  events: EventBus | undefined,
  citizenId: string | undefined,
  mutate: () => { placed: number; total: number } | undefined,
): { persisted: boolean; write: ReturnType<CivilizationStore["safeWrite"]> } {
  if (!store.isOpen()) {
    return { persisted: false, write: { ok: false, reason: "closed" } };
  }
  let snapshot: { placed: number; total: number } | undefined;
  const write = store.safeWrite("saveSettlement:progress", () => {
    snapshot = mutate();
  });
  if (!write.ok || !snapshot) {
    return { persisted: false, write };
  }
  events?.emit(
    createEvent(
      "ConstructionProgress",
      { placed: snapshot.placed, total: snapshot.total, persisted: true },
      citizenId,
    ),
  );
  return { persisted: true, write };
}

/**
 * Planks that must be in hand before the next shelter block can be placed: one for a plank
 * cell, the crafting cost for a chest or crafting table not yet held, nothing otherwise.
 */
export function planksNeededForNext(blockName: string, holds: (name: string) => boolean): number {
  if (blockName.endsWith("_planks")) return 1;
  if (holds(blockName)) return 0;
  if (blockName === "chest") return 8;
  if (blockName === "crafting_table") return 4;
  return 0;
}

function updateSettlementFromInventory(
  ctx: SkillContext,
  store: CivilizationStore,
): ReturnType<CivilizationStore["safeWrite"]> | undefined {
  if (!store.isOpen()) return { ok: false, reason: "closed" };
  // Personal inventory is not a transfer into a community store.
  if (store.hasScopedOwnership()) return undefined;
  return store.safeWrite("saveSettlement", () => {
    const settlement = store.getSettlement();
    const items = ctx.bot.inventory.items();
    const wood = items
      .filter((i) => i.name.endsWith("_log") || i.name.endsWith("_planks"))
      .reduce((s, i) => s + i.count, 0);
    const stone = items
      .filter((i) => i.name === "cobblestone" || i.name === "stone")
      .reduce((s, i) => s + i.count, 0);
    const food = items.filter((i) => FOOD_ITEM_NAMES.has(i.name)).reduce((s, i) => s + i.count, 0);
    const tools = items
      .filter((i) => i.name.includes("pickaxe") || i.name.includes("_axe"))
      .reduce((s, i) => s + i.count, 0);
    settlement.wood = Math.max(settlement.wood, wood);
    settlement.stone = Math.max(settlement.stone, stone);
    settlement.food = Math.max(settlement.food, food);
    settlement.tools = Math.max(settlement.tools, tools);
    store.saveSettlement(settlement);
  });
}

export function bodyContext(
  body: MinecraftBody,
  signal?: AbortSignal,
  events?: EventBus,
  citizenId?: string,
): SkillContext | undefined {
  const bot = body.getBot();
  if (!bot?.entity) return undefined;
  return { body, bot, signal, events, citizenId, timeoutMs: 22_000 };
}
