import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import {
  distance,
  fail,
  ok,
  abortedResult,
  classifyEntityPresence,
  entityGoneMessage,
  type ActionFailure,
  type ActionResult,
  type Vec3,
} from "@civ/shared";
import {
  DISPOSABLE_SCAFFOLD,
  PROTECTED_BLOCK_NAMES,
  isProtectedFromPathfinder,
  movedEnough,
  recoveryAttempts,
} from "./path-recovery.js";
import { noteYield, occupantNear, occupancyYieldCount, registerOccupancy } from "./occupancy.js";
import {
  chooseStandingDestination,
  inspectLocalTerrain,
  localEscape,
  localEscapeCells,
  type TerrainKind,
} from "./local-escape.js";
import {
  arrivalAccepted,
  attemptStepJump,
  evaluateStepJump,
  isMovementStall,
  movementActivity,
  releaseMovementControls,
  STEP_JUMP_LIMITS,
  tryOpenAdjacentDoor,
  waitUntilOnGround,
} from "./step-jump.js";
import { logChosenPath, logStuckTerrain } from "./nav-diagnostics.js";
import { terrainMemory } from "./terrain-memory.js";
import {
  attemptHazardBridge,
  cellIsUnsafeToEnter,
  classifyHazardName,
  headingToward,
  hazardAhead,
  type HazardSighting,
  pathContainsUnsafeCell,
  planHazardRecovery,
  MAX_HAZARD_REROUTES,
  SAFE_FALL_MAX_DROP,
  retreatFromHazard,
  type HazardKind,
} from "./hazard-nav.js";
import { isWayThroughGate, mayEnterCell, shuttingDoors } from "./doors.js";
import { climbsAway, planLandRoutes, refusedClimb } from "./land-movements.js";
import type { RoutePlanner } from "./route-move.js";
import { cellToStepBackTo, followRoute, stopWithoutFalling } from "./route-guard.js";
import { installModernMovement } from "./movement-sync.js";
import {
  obstacleCellFrom,
  recoverTakeoffHeadroom,
  stepToStandingCell,
  twoBlockRecovery,
} from "./obstacle-detour.js";

const require = createRequire(import.meta.url);
const pathfinderModule = require("mineflayer-pathfinder") as {
  pathfinder: (bot: Bot) => void;
  Movements: new (bot: Bot) => MovementSettings;
  goals: {
    GoalNear: new (x: number, y: number, z: number, range: number) => unknown;
    GoalFollow: new (entity: unknown, range: number) => unknown;
    GoalGetToBlock: new (x: number, y: number, z: number) => unknown;
    GoalLookAtBlock: new (
      pos: { x: number; y: number; z: number },
      world: unknown,
      options?: { reach?: number },
    ) => unknown;
  };
};
const { pathfinder, Movements, goals } = pathfinderModule;

type MovementSettings = {
  canDig: boolean;
  scafoldingBlocks: number[];
  allowParkour: boolean;
  allow1by1towers: boolean;
  maxDropDown: number;
  infiniteLiquidDropdownDistance: boolean;
  dontMineUnderFallingBlock: boolean;
  blocksCantBreak: Set<number>;
  blocksToAvoid?: Set<number>;
  climbables?: Set<number>;
  canOpenDoors?: boolean;
  entityCost?: number;
  liquidCost?: number;
  digCost?: number;
  placeCost?: number;
  allowSprinting?: boolean;
  exclusionAreasStep?: Array<(block: { position?: Vec3; name?: string }) => number>;
  getMoveParkourForward?: (node: Vec3, dir: { x: number; z: number }, neighbors: Vec3[]) => void;
};

/** Extra steps worth taking to stay a block away from lava. */
const NEAR_LAVA_COST = 6;
const HARM_MEMORY_MS = 1_000;
/** The pathfinder takes no step that costs more than 100. */
const NEVER_STEP_COST = 101;

/** Normal walking never mines. Explicit mining skills dig the chosen block themselves. */
export const NORMAL_NAVIGATION_CAN_DIG = false;

export type MovementProfile = "SAFE_NAVIGATION" | "RESOURCE_APPROACH" | "CONTROLLED_EXCAVATION";

export function movementAllowsDig(profile: MovementProfile): boolean {
  return profile === "CONTROLLED_EXCAVATION";
}

export type PathfinderApi = {
  readonly movements?: MovementSettings;
  setMovements: (movements: MovementSettings) => void;
  setGoal: (goal: unknown, dynamic?: boolean) => void;
  stop: () => void;
  goto: (goal: unknown) => Promise<void>;
  getPathTo?: (
    movements: MovementSettings,
    goal: unknown,
    timeout?: number,
  ) => { status?: string; cost?: number };
};

const configured = new WeakMap<Bot, { api: PathfinderApi; key: string }>();
let activePaths = 0;
let lastPathMs = 0;
let pathAttempts = 0;
let pathSuccess = 0;
let pathTimeout = 0;
let pathStuck = 0;

export function activePathCount(): number {
  return activePaths;
}

export function lastPathDurationMs(): number {
  return lastPathMs;
}

export function pathMetrics(): {
  attempts: number;
  success: number;
  timeout: number;
  stuck: number;
  yields: number;
  active: number;
} {
  return {
    attempts: pathAttempts,
    success: pathSuccess,
    timeout: pathTimeout,
    stuck: pathStuck,
    yields: occupancyYieldCount(),
    active: activePaths,
  };
}

function botPathfinder(bot: Bot): PathfinderApi {
  return (bot as unknown as { pathfinder: PathfinderApi }).pathfinder;
}

function scaffoldingIds(bot: Bot): number[] {
  const held = new Set((bot.inventory?.items() ?? []).map((item) => item.name));
  const ids: number[] = [];
  for (const name of DISPOSABLE_SCAFFOLD) {
    if (!held.has(name)) continue;
    const id = bot.registry.itemsByName[name]?.id;
    if (typeof id === "number") ids.push(id);
  }
  return ids;
}

export function invalidateMovementCache(bot: Bot): void {
  configured.delete(bot);
}

export function configureMovements(
  bot: Bot,
  profile: MovementProfile = "SAFE_NAVIGATION",
): PathfinderApi {
  bot.loadPlugin(pathfinder);
  const scaffold = scaffoldingIds(bot);
  const key = `${profile}:${scaffold.join(",")}`;
  const existing = configured.get(bot);
  if (existing && existing.key === key) {
    return existing.api;
  }
  installModernMovement(bot);
  const movements = new Movements(bot);
  movements.canDig = movementAllowsDig(profile);
  // getMoveJumpUp is always registered: ordinary 1-block step-ups. Parkour is 2-block gaps.
  movements.allowParkour = true;
  movements.allowSprinting = true;
  movements.allow1by1towers = false;
  movements.maxDropDown = profile === "CONTROLLED_EXCAVATION" ? 3 : 1;
  movements.infiniteLiquidDropdownDistance = false;
  movements.dontMineUnderFallingBlock = true;
  movements.scafoldingBlocks = profile === "CONTROLLED_EXCAVATION" ? scaffold : [];
  movements.entityCost = 8;
  movements.liquidCost = 8;
  movements.digCost = 10;
  movements.placeCost = 8;
  if (typeof movements.canOpenDoors === "boolean") movements.canOpenDoors = true;
  const hazards = [
    "lava",
    "flowing_lava",
    "fire",
    "soul_fire",
    "magma_block",
    "cactus",
    "campfire",
    "soul_campfire",
    // No obstacle to the pathfinder, but each hurts whoever walks through it.
    "powder_snow",
    "sweet_berry_bush",
    "wither_rose",
  ];
  for (const name of hazards) {
    const id = bot.registry.blocksByName[name]?.id;
    if (typeof id === "number") movements.blocksToAvoid?.add(id);
  }
  const vine = bot.registry.blocksByName["vine"]?.id;
  if (typeof vine === "number") movements.climbables?.add(vine);
  refuseJumpsOverHarm(bot, movements);
  protectFromPathfinder(bot, movements);
  planLandRoutes(bot, movements as unknown as RoutePlanner);
  const api = botPathfinder(bot);
  api.setMovements(movements);
  configured.set(bot, { api, key });
  return api;
}

/**
 * The hazard check stops a walk as soon as the body is over a fall, lava or fire, also in the middle of a jump, and a
 * body stopped in the air drops straight in. So never plan a jump over a cell that check refuses, nor a step onto
 * magma or a campfire, and keep a block away from lava where there is room: a body that cuts its corner touches it.
 */
function refuseJumpsOverHarm(bot: Bot, movements: MovementSettings): void {
  const planJumps = movements.getMoveParkourForward?.bind(movements);
  if (!planJumps) return;
  movements.getMoveParkourForward = (node, dir, neighbors) => {
    const jumps: Vec3[] = [];
    planJumps(node, dir, jumps);
    for (const landing of jumps) {
      const length = Math.max(Math.abs(landing.x - node.x), Math.abs(landing.z - node.z));
      let clear = true;
      for (let d = 1; clear && d < length; d += 1) {
        const over = { x: node.x + dir.x * d, y: node.y, z: node.z + dir.z * d };
        // The body rises into the next cell up at the top of the jump.
        clear =
          !cellIsUnsafeToEnter(bot, over) && !cellIsUnsafeToEnter(bot, { ...over, y: over.y + 1 });
      }
      if (clear) neighbors.push(landing);
    }
  };
  // One search asks about the same cells many times over.
  const known = new Map<string, HazardKind | undefined>();
  let knownSince = 0;
  const harmAt = (x: number, y: number, z: number) => {
    const key = `${x},${y},${z}`;
    if (known.has(key)) return known.get(key);
    const kind = classifyHazardName(bot.blockAt(new Vec3Class(x, y, z))?.name);
    const harm = kind === "water" ? undefined : kind;
    known.set(key, harm);
    return harm;
  };
  movements.exclusionAreasStep?.push((block) => {
    const at = block.position;
    if (!at) return 0;
    if (Date.now() - knownSince > HARM_MEMORY_MS) {
      known.clear();
      knownSince = Date.now();
    }
    if (harmAt(at.x, at.y - 1, at.z)) return NEVER_STEP_COST;
    for (const dx of [-1, 0, 1])
      for (const dz of [-1, 0, 1])
        if (harmAt(at.x + dx, at.y, at.z + dz) === "lava") return NEAR_LAVA_COST;
    return 0;
  });
}

function protectFromPathfinder(bot: Bot, movements: MovementSettings): void {
  const names = new Set(PROTECTED_BLOCK_NAMES);
  const byName = bot.registry.blocksByName as Record<string, { id: number; name: string }>;
  for (const block of Object.values(byName)) {
    if (!block?.name) continue;
    if (isProtectedFromPathfinder(block.name) || names.has(block.name)) {
      movements.blocksCantBreak.add(block.id);
    }
  }
}

export function loadPathfinder(bot: Bot): PathfinderApi {
  return configureMovements(bot);
}

/** Shared default for Atlas/Maya/Theo/Ava/Kai: 1.21 input merge plus verified one-block auto-jump. */
export function installSharedNavigator(bot: Bot): PathfinderApi {
  installModernMovement(bot);
  return configureMovements(bot);
}

/** Doors that were opened on the way and could not be shut again are listed in the result. */
type Arrival = ActionResult<{ position: Vec3; distance: number; doorsLeftOpen?: string[] }>;

type MoveOptions = {
  range?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  recover?: boolean;
  allowHazardBridge?: boolean;
};

const recoveryLock = new WeakSet<Bot>();

/** Where the last search for a route gave up, for the reason a failed trip gives. */
type RouteEnd = { at: Vec3; searchedAll: boolean };
const routeEnds = new WeakMap<Bot, RouteEnd>();

function noSafeRoute(
  bot: Bot,
  target: Vec3,
): { hazard: HazardSighting; at: Vec3; reason: string; searchedAll: boolean } | undefined {
  const end = routeEnds.get(bot);
  const hazard = end && hazardAhead(bot, target, end.at);
  if (!hazard || hazard.kind === "water") return undefined;
  const { x, y, z } = hazard.cell;
  return {
    hazard,
    at: end.at,
    searchedAll: end.searchedAll,
    reason: `no safe route to ${fmt(target)}: ${hazard.kind} at ${x},${y},${z}, past ${fmt(end.at)}`,
  };
}

/**
 * Runs a trip that ends when the body dies, whatever the trip is busy with at that moment: walking, a hop, a wait or
 * a way round. A respawned body stands somewhere else, and nobody asked for a trip from there.
 */
async function untilDeath(
  bot: Bot,
  target: Vec3,
  signal: AbortSignal | undefined,
  trip: (signal: AbortSignal) => Promise<Arrival>,
): Promise<Arrival> {
  const started = Date.now();
  const stop = new AbortController();
  let died = false;
  const onAbort = () => stop.abort();
  const onDeath = () => {
    died = true;
    stop.abort();
  };
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  bot.once("death", onDeath);
  refusedClimb(bot);
  try {
    const result = await trip(stop.signal);
    if (!died || signal?.aborted) {
      const climb = result.success || signal?.aborted ? undefined : refusedClimb(bot);
      return result.success || !climb ? result : { ...result, error: `${result.error}; ${climb}` };
    }
    releaseMovementControls(bot);
    return fail("DEAD", `the body died on the way to ${fmt(target)}`, Date.now() - started, false);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    bot.removeListener("death", onDeath);
  }
}

export async function moveToPosition(
  bot: Bot,
  target: Vec3,
  options: MoveOptions = {},
): Promise<Arrival> {
  // Doors last: also after a death the result says which door stayed open.
  return shuttingDoors(bot, () =>
    untilDeath(bot, target, options.signal, (signal) =>
      travelTo(bot, target, { ...options, signal }),
    ),
  );
}

async function travelTo(bot: Bot, target: Vec3, options: MoveOptions): Promise<Arrival> {
  const started = Date.now();
  const budget = options.timeoutMs ?? 22_000;
  const recover = options.recover !== false;
  const waitStart = Date.now();
  while (activePaths >= 3 && Date.now() - waitStart < 4_000 && !options.signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const unloaded = await waitForGround(bot, target, Math.min(3_000, budget), options.signal);
  if (unloaded) return unloaded;

  if (recover) {
    const report = inspectLocalTerrain(bot);
    if (report && report.kind !== "open" && report.kind !== "deep_pit") {
      const remaining = budget - (Date.now() - started);
      if (remaining > 900) {
        const escaped = await tryLocalReposition(bot, Math.min(6_000, remaining), options.signal);
        if (
          escaped.success === false &&
          (escaped.code === "CANCELLED" || escaped.code === "NOT_CONNECTED")
        ) {
          return escaped;
        }
      }
    }
  }

  const climb = Boolean(bot.entity && target.y > bot.entity.position.y + 0.4);
  const goingDown = Boolean(bot.entity && target.y < bot.entity.position.y - 0.4);
  const minY = bot.entity
    ? goingDown
      ? Math.floor(target.y)
      : Math.floor(bot.entity.position.y)
    : undefined;
  const standing =
    chooseStandingDestination(bot, target, 3, minY !== undefined ? { minY } : undefined) ?? target;
  const attempts = recover
    ? recoveryAttempts(standing, options.range ?? 2, 3, { climb, noDrop: !goingDown })
    : [{ x: standing.x, y: standing.y, z: standing.z, range: options.range ?? 2 }];

  let last: ActionResult<{ position: Vec3; distance: number }> | undefined;
  let triedEscape = false;
  for (const attempt of attempts) {
    const remaining = budget - (Date.now() - started);
    if (remaining < 800) break;
    last = await attemptGoto(bot, attempt, {
      timeoutMs: last ? Math.min(10_000, remaining) : remaining,
      signal: options.signal,
      allowHazardBridge: options.allowHazardBridge,
    });
    lastPathMs = last.durationMs;
    if (last.success) {
      const pos = bot.entity?.position;
      if (pos && arrivalAccepted(pos, target, options.range ?? 2)) return last;
      last = fail(
        "VERIFY_FAILED",
        `arrived at waypoint not the goal; finished ${pos ? fmt(pos) : "?"} from ${fmt(target)}`,
        last.durationMs,
        true,
      );
      continue;
    }
    if (last.code === "CANCELLED" || last.code === "NOT_CONNECTED") return last;
    if (bot.entity?.position && !groundIsLoaded(bot, target)) {
      // The server moved the body somewhere it has no blocks of yet, and the trip stopped there.
      const left = budget - (Date.now() - started);
      const missing = await waitForGround(bot, target, Math.min(3_000, left), options.signal);
      if (missing) return missing;
      continue;
    }
    if (!last.retryable) return last;
    if (
      !triedEscape &&
      recover &&
      (last.code === "NAV_NO_INITIAL_PROGRESS" || last.code === "PATH_FAILED")
    ) {
      triedEscape = true;
      const leftover = budget - (Date.now() - started);
      if (leftover > 900) {
        await tryLocalReposition(bot, Math.min(5_000, leftover), options.signal);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const failed =
    last ?? fail("PATH_FAILED", `goal unreachable near ${fmt(target)}`, Date.now() - started, true);
  lastPathMs = failed.durationMs;
  return failed;
}

/** The blocks at the feet and below, here and one step towards the target. What lies behind does not matter. */
function groundIsLoaded(bot: Bot, target: Vec3): boolean {
  const at = bot.entity?.position;
  if (!at) return false;
  const dx = Math.floor(target.x) + 0.5 - at.x;
  const dz = Math.floor(target.z) + 0.5 - at.z;
  const away = Math.max(1, Math.hypot(dx, dz));
  return [0, 1].every((step) =>
    [0, -1].every((dy) =>
      bot.blockAt(
        new Vec3Class(at.x + (dx / away) * step, at.y + dy, at.z + (dz / away) * step).floored(),
      ),
    ),
  );
}

/** Just after a respawn or a teleport there may be no blocks around the body yet. Nothing if there are. */
async function waitForGround(
  bot: Bot,
  target: Vec3,
  waitMs: number,
  signal?: AbortSignal,
): Promise<ActionFailure | undefined> {
  const started = Date.now();
  while (bot.entity?.position && !groundIsLoaded(bot, target)) {
    const waited = Date.now() - started;
    if (signal?.aborted) return fail("CANCELLED", "Operation cancelled", waited, false);
    if (waited >= waitMs) {
      return fail(
        "NAV_NO_INITIAL_PROGRESS",
        `the ground around ${fmt(bot.entity.position)} has not loaded yet, so the trip to ${fmt(target)} did not start; waited ${(waited / 1000).toFixed(0)} s`,
        waited,
        true,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

async function tryLocalReposition(
  bot: Bot,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ActionResult<{ position: Vec3; distance: number; kind?: TerrainKind }>> {
  const report = inspectLocalTerrain(bot);
  if (!report) return fail("NOT_CONNECTED", "Cannot reposition without a body", 0);
  if (report.kind === "open") {
    return ok({ position: report.position, distance: 0, kind: report.kind }, 0);
  }
  if (report.kind === "deep_pit") {
    return fail(
      "PATH_BLOCKED",
      `no walkable rim out of pit without mining (${report.reason})`,
      0,
      true,
    );
  }
  const jumped = await localEscape(bot, { timeoutMs: Math.min(timeoutMs, 5_000), signal });
  if (jumped.success || jumped.code === "CANCELLED" || jumped.code === "NOT_CONNECTED")
    return jumped;
  const rim = localEscapeCells(bot)[0];
  if (!rim) return jumped;
  const remaining = timeoutMs - jumped.durationMs;
  if (remaining < 800) return jumped;
  const moved = await attemptGoto(
    bot,
    { x: rim.x, y: rim.y, z: rim.z, range: 1 },
    { timeoutMs: Math.min(3_500, remaining), signal },
  );
  if (moved.success) return ok({ ...moved.data, kind: report.kind }, moved.durationMs);
  return jumped;
}

async function attemptGoto(
  bot: Bot,
  target: { x: number; y: number; z: number; range: number },
  options: { timeoutMs: number; signal?: AbortSignal; allowHazardBridge?: boolean },
): Promise<ActionResult<{ position: Vec3; distance: number }>> {
  if (options.signal?.aborted) return abortedResult(0);
  if (!bot.entity?.position) {
    return fail("NOT_CONNECTED", "Bot is not spawned", 0);
  }
  const occupied = occupantNear({ x: target.x, y: target.y, z: target.z }, bot.username, 1.2);
  if (occupied) {
    noteYield();
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  const climbGoal = Boolean(bot.entity && target.y > bot.entity.position.y + 0.4);
  const goal = new goals.GoalNear(
    Math.floor(target.x),
    Math.floor(target.y),
    Math.floor(target.z),
    climbGoal ? 0 : Math.max(1, Math.floor(target.range)),
  );
  return runGoto(bot, goal, target, options);
}

export async function moveToLookAtBlock(
  bot: Bot,
  block: Vec3,
  options: { timeoutMs?: number; signal?: AbortSignal; reach?: number } = {},
): Promise<Arrival> {
  const started = Date.now();
  if (!bot.entity?.position) {
    return fail("NOT_CONNECTED", "Bot is not spawned", Date.now() - started);
  }
  const goal = new goals.GoalLookAtBlock(
    new Vec3Class(Math.floor(block.x), Math.floor(block.y), Math.floor(block.z)),
    bot.world,
    { reach: options.reach ?? 4.5 },
  );
  return shuttingDoors(bot, () =>
    untilDeath(bot, block, options.signal, (signal) =>
      runGoto(
        bot,
        goal,
        { ...block, range: options.reach ?? 4.5 },
        { timeoutMs: options.timeoutMs ?? 12_000, signal },
      ),
    ),
  );
}

export async function moveToGetToBlock(
  bot: Bot,
  block: Vec3,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Arrival> {
  const goal = new goals.GoalGetToBlock(
    Math.floor(block.x),
    Math.floor(block.y),
    Math.floor(block.z),
  );
  return shuttingDoors(bot, () =>
    untilDeath(bot, block, options.signal, (signal) =>
      runGoto(
        bot,
        goal,
        { ...block, range: 2 },
        { timeoutMs: options.timeoutMs ?? 12_000, signal },
      ),
    ),
  );
}

function climbMinY(bot: Bot, target: { x: number; y: number; z: number }): number | undefined {
  const y = bot.entity?.position.y;
  if (y === undefined) return undefined;
  if (target.y > y + 0.4) return Math.floor(target.y);
  return undefined;
}

/** Going downhill by more than a step. */
function isDescent(from: Vec3, target: { y: number }): boolean {
  return target.y < from.y - 1;
}

/**
 * #115: sprinting, the pathfinder cuts corners of a slope by jumping, and carries the body out over
 * drops that its own path walks around. The hazard check then stops the trip in mid-air. So a trip
 * that leads down is walked. Read by the pathfinder on every tick.
 */
function setSprinting(pf: PathfinderApi, allowed: boolean): void {
  if (pf.movements) pf.movements.allowSprinting = allowed;
}

function haltPathfinder(bot: Bot, pf: PathfinderApi): void {
  stopWithoutFalling(bot, () => {
    try {
      pf.stop();
    } catch {
      // ignore
    }
    try {
      pf.setGoal(null);
    } catch {
      // ignore
    }
  });
  releaseMovementControls(bot);
}

async function runGoto(
  bot: Bot,
  goal: unknown,
  target: { x: number; y: number; z: number; range?: number },
  options: { timeoutMs: number; signal?: AbortSignal; allowHazardBridge?: boolean },
): Promise<ActionResult<{ position: Vec3; distance: number }>> {
  const result = await runGotoWithRecovery(bot, goal, target, options);
  if (!result.success) logStuckTerrain(bot, result.code, target);
  return result;
}

function notLoaded(target: Vec3, cell: Vec3, waitedMs: number): ActionFailure {
  return fail(
    "PATH_FAILED",
    `the ground at ${fmt(cell)}, on the way to ${fmt(target)}, has not loaded yet`,
    waitedMs,
    true,
  );
}

/**
 * The known world ends on the way. Blocks arrive as the body gets nearer, so it goes as far as it can see, and only then
 * waits for more. Nothing if there is something new to try.
 */
async function towardsUnloaded(
  bot: Bot,
  target: Vec3,
  end: { at: Vec3; hazard: HazardSighting },
  leftMs: number,
  signal?: AbortSignal,
): Promise<ActionResult<{ position: Vec3; distance: number }> | undefined> {
  const started = Date.now();
  const from = bot.entity?.position.clone();
  const { at, hazard } = end;
  if (from && Math.hypot(at.x + 0.5 - from.x, at.z + 0.5 - from.z) > 2.5) {
    const edge = new goals.GoalNear(at.x, at.y, at.z, 1);
    const walked = await runGotoOnce(bot, edge, { ...at, range: 1 }, { timeoutMs: leftMs, signal });
    if (!walked.success && !walked.retryable) return walked;
    const now = bot.entity?.position;
    if (now && Math.hypot(now.x - from.x, now.z - from.z) > 1) return undefined;
  }
  const cell = new Vec3Class(hazard.cell.x, hazard.cell.y - 1, hazard.cell.z);
  const until = Math.min(Date.now() + 3_000, started + leftMs - 500);
  while (!bot.blockAt(cell)) {
    if (signal?.aborted) return abortedResult(Date.now() - started);
    if (Date.now() >= until) return notLoaded(target, hazard.cell, Date.now() - started);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

async function runGotoWithRecovery(
  bot: Bot,
  goal: unknown,
  target: { x: number; y: number; z: number; range?: number },
  options: { timeoutMs: number; signal?: AbortSignal; allowHazardBridge?: boolean },
): Promise<ActionResult<{ position: Vec3; distance: number }>> {
  const started = Date.now();
  let recoveries = 0;
  let hazardReroutes = 0;
  let lastObstacle = "none";
  let last: ActionResult<{ position: Vec3; distance: number }> | undefined;
  while (Date.now() - started < options.timeoutMs - 400) {
    if (options.signal?.aborted) {
      haltPathfinder(bot, configureMovements(bot));
      return abortedResult(Date.now() - started);
    }
    const slice = options.timeoutMs - (Date.now() - started);
    last = await runGotoOnce(bot, goal, target, { timeoutMs: slice, signal: options.signal });
    if (last.success) return last;
    if (
      last.code === "CANCELLED" ||
      last.code === "NOT_CONNECTED" ||
      (last.code === "HAZARD_BLOCKED" && last.retryable === false) ||
      (last.code === "PATH_BLOCKED" && last.retryable === false)
    ) {
      haltPathfinder(bot, configureMovements(bot));
      return last;
    }
    const stallLike =
      last.code === "STUCK" ||
      last.code === "NAV_NO_INITIAL_PROGRESS" ||
      last.code === "PATH_FAILED" ||
      last.code === "TIMEOUT" ||
      last.code === "VERIFY_FAILED" ||
      last.code === "PATH_BLOCKED" ||
      last.code === "HAZARD_BLOCKED";
    if (!stallLike) break;
    const unsafe = noSafeRoute(bot, target);
    if (unsafe?.hazard.name === "unloaded") {
      const left = options.timeoutMs - (Date.now() - started);
      const missing = await towardsUnloaded(bot, target, unsafe, left, options.signal);
      if (missing) return missing;
      continue;
    }
    if (unsafe?.searchedAll) {
      // Every step the body could take was looked at, so walking to and fro here finds nothing new.
      const here = bot.entity?.position;
      const plan = here && planHazardRecovery(bot, here, target, unsafe.hazard);
      if (plan?.action !== "bypass" || plan.drop === 0) {
        haltPathfinder(bot, configureMovements(bot));
        return fail("HAZARD_BLOCKED", unsafe.reason, Date.now() - started, false, {
          goal: target,
          position: here,
          attempts: recoveries,
          obstacle: unsafe.hazard.name,
          teleported: false,
        });
      }
    }
    if (recoveryLock.has(bot)) break;
    recoveryLock.add(bot);
    try {
      haltPathfinder(bot, configureMovements(bot));
      await waitUntilOnGround(bot, 6, options.signal);
      const memory = terrainMemory(bot);
      memory.observeVisible(bot);
      const here = bot.entity?.position;
      if (!here) break;
      const hazard = hazardAhead(bot, target);
      if (
        hazard &&
        (hazard.kind === "lava" ||
          hazard.kind === "magma" ||
          hazard.kind === "fire" ||
          hazard.kind === "fall")
      ) {
        lastObstacle = hazard.name;
        releaseMovementControls(bot);
        if (hazardReroutes >= MAX_HAZARD_REROUTES) {
          haltPathfinder(bot, configureMovements(bot));
          return fail(
            "HAZARD_BLOCKED",
            `${hazard.kind} at ${hazard.cell.x},${hazard.cell.y},${hazard.cell.z}; halted at ${fmt(here)}; reroute budget exhausted`,
            Date.now() - started,
            false,
            {
              goal: target,
              position: here,
              attempts: hazardReroutes,
              obstacle: hazard.name,
              teleported: false,
            },
          );
        }
        const heading = headingToward(here, target);
        const retreated = await retreatFromHazard(bot, heading, options.signal);
        if (options.signal?.aborted) {
          haltPathfinder(bot, configureMovements(bot));
          return abortedResult(Date.now() - started);
        }
        const stand = retreated.success ? retreated.data.position : here;
        memory.markEdgeBlocked(here, hazard.cell, `${hazard.kind} ahead`, hazard.name);
        const recovery = planHazardRecovery(bot, stand, target, hazard);
        if (recovery.action === "bypass") {
          const tries = [recovery.cell, ...recovery.alternatives];
          let moved = false;
          for (const cell of tries) {
            if (options.signal?.aborted) {
              haltPathfinder(bot, configureMovements(bot));
              return abortedResult(Date.now() - started);
            }
            const stepped = await stepToStandingCell(bot, cell, options.signal, {
              maxDrop: recovery.drop > 0 ? SAFE_FALL_MAX_DROP : 0,
            });
            if (options.signal?.aborted) {
              haltPathfinder(bot, configureMovements(bot));
              return abortedResult(Date.now() - started);
            }
            if (stepped.moved) {
              moved = true;
              hazardReroutes += 1;
              goal = new goals.GoalNear(
                Math.floor(target.x),
                Math.floor(target.y),
                Math.floor(target.z),
                Math.max(1, Math.floor(target.range ?? 2)),
              );
              break;
            }
          }
          if (moved) continue;
        }
        if (options.allowHazardBridge && hazard.kind === "lava") {
          const bridged = await attemptHazardBridge(bot, hazard.cell, {
            allowConstruction: true,
            signal: options.signal,
          });
          if (options.signal?.aborted) {
            haltPathfinder(bot, configureMovements(bot));
            return abortedResult(Date.now() - started);
          }
          if (bridged.success) {
            hazardReroutes += 1;
            continue;
          }
        }
        haltPathfinder(bot, configureMovements(bot));
        return fail(
          "HAZARD_BLOCKED",
          recovery.action === "blocked"
            ? recovery.reason
            : `${hazard.kind} at ${hazard.cell.x},${hazard.cell.y},${hazard.cell.z}; halted at ${fmt(stand)}; bypass did not move`,
          Date.now() - started,
          false,
          {
            goal: target,
            position: stand,
            attempts: hazardReroutes,
            obstacle: hazard.name,
            teleported: false,
          },
        );
      }
      if (recoveries >= STEP_JUMP_LIMITS.maxRecoveries) break;
      recoveries += 1;
      let jump = evaluateStepJump(bot, target);
      if (jump.ok && !mayEnterCell(bot, here, jump.landing)) {
        jump = { ok: false, reason: "a gate of someone else", obstacle: "gate" };
      }
      lastObstacle = jump.ok ? jump.obstacle : (jump.obstacle ?? jump.reason);
      if (jump.ok) {
        let hopped = await attemptStepJump(bot, jump.landing, options.signal);
        if (!hopped.landed && !options.signal?.aborted) {
          hopped = await attemptStepJump(bot, jump.landing, options.signal);
        }
        if (options.signal?.aborted) {
          haltPathfinder(bot, configureMovements(bot));
          return abortedResult(Date.now() - started);
        }
        if (hopped.landed) continue;
        memory.markEdgeBlocked(here, jump.landing, "jump did not land", jump.obstacle);
      } else if (jump.reason.includes("door")) {
        const door = await tryOpenAdjacentDoor(bot, options.signal);
        if (options.signal?.aborted) {
          haltPathfinder(bot, configureMovements(bot));
          return abortedResult(Date.now() - started);
        }
        if (door.handled) continue;
      } else if (isWayThroughGate(bot, here, obstacleCellFrom(here, headingToward(here, target)))) {
        // It waited there for the server, or for the search to get past the gate: look for the way again.
        continue;
      } else if (jump.reason.includes("headroom at takeoff")) {
        const freed = await recoverTakeoffHeadroom(bot, target, memory, options.signal);
        if (options.signal?.aborted) {
          haltPathfinder(bot, configureMovements(bot));
          return abortedResult(Date.now() - started);
        }
        if (freed !== "none") continue;
        // Mark the way ahead unreachable so the next attempt plans a different route.
        const ahead = headingToward(here, target);
        memory.markEdgeBlocked(
          here,
          {
            x: Math.floor(here.x) + ahead.dx,
            y: Math.floor(here.y),
            z: Math.floor(here.z) + ahead.dz,
          },
          jump.reason,
          "headroom",
        );
      } else {
        const detour = twoBlockRecovery(bot, target, memory);
        if (detour.action === "detour") {
          const stepped = await stepToStandingCell(bot, detour.side, options.signal);
          if (options.signal?.aborted) {
            haltPathfinder(bot, configureMovements(bot));
            return abortedResult(Date.now() - started);
          }
          if (stepped.moved) {
            goal = new goals.GoalNear(
              Math.floor(target.x),
              Math.floor(target.y),
              Math.floor(target.z),
              Math.max(1, Math.floor(target.range ?? 2)),
            );
            continue;
          }
        }
        if (detour.action === "blocked" || detour.action === "detour") {
          haltPathfinder(bot, configureMovements(bot));
          return fail(
            "PATH_BLOCKED",
            detour.action === "blocked"
              ? detour.reason
              : `two-block ${detour.obstacle} at ${detour.obstacleCell.x},${detour.obstacleCell.y},${detour.obstacleCell.z}; side-step did not move`,
            Date.now() - started,
            false,
            {
              goal: target,
              position: here,
              attempts: recoveries,
              obstacle: detour.obstacle,
              teleported: false,
            },
          );
        }
        if (jump.obstacle) {
          const obsHeading = headingToward(here, target);
          memory.markEdgeBlocked(
            here,
            {
              x: Math.floor(here.x) + obsHeading.dx,
              y: Math.floor(here.y),
              z: Math.floor(here.z) + obsHeading.dz,
            },
            jump.reason,
            jump.obstacle,
          );
        }
      }
      const avoid = new Set(memory.treeCells().map((cell) => `${cell.x},${cell.y},${cell.z}`));
      const nearby =
        memory.aroundStanding(bot, target, 3).find((cell) => !memory.isEdgeBlocked(here, cell)) ??
        chooseStandingDestination(bot, target, 2, { avoid, minY: climbMinY(bot, target) });
      if (nearby && !memory.isEdgeBlocked(here, nearby)) {
        goal = new goals.GoalNear(
          Math.floor(nearby.x),
          Math.floor(nearby.y),
          Math.floor(nearby.z),
          Math.max(1, Math.floor(target.range ?? 2)),
        );
        continue;
      }
    } finally {
      recoveryLock.delete(bot);
    }
    break;
  }
  const pos = bot.entity?.position;
  const here = pos ? fmt({ x: pos.x, y: pos.y, z: pos.z }) : "unknown";
  const failed =
    last ?? fail("STUCK", `stuck at ${here} heading to ${fmt(target)}`, Date.now() - started, true);
  if (failed.success) return failed;
  const unsafe = failed.code === "NOT_CONNECTED" ? undefined : noSafeRoute(bot, target);
  if (unsafe?.hazard.name === "unloaded") {
    return notLoaded(target, unsafe.hazard.cell, Date.now() - started);
  }
  if (unsafe) {
    haltPathfinder(bot, configureMovements(bot));
    return fail("HAZARD_BLOCKED", unsafe.reason, Date.now() - started, false, {
      goal: target,
      position: pos,
      attempts: recoveries,
      obstacle: unsafe.hazard.name,
      teleported: false,
    });
  }
  if (failed.code === "HAZARD_BLOCKED") {
    haltPathfinder(bot, configureMovements(bot));
    return fail(
      "HAZARD_BLOCKED",
      `${failed.error}; at ${here} heading to ${fmt(target)}; recoveries=${recoveries} obstacle=${lastObstacle}`,
      Date.now() - started,
      false,
      {
        goal: target,
        position: pos,
        attempts: recoveries,
        obstacle: lastObstacle,
        teleported: false,
      },
    );
  }
  if (failed.code === "PATH_BLOCKED") {
    haltPathfinder(bot, configureMovements(bot));
    return fail(
      "PATH_BLOCKED",
      `${failed.error}; at ${here} heading to ${fmt(target)}; recoveries=${recoveries} obstacle=${lastObstacle}`,
      Date.now() - started,
      failed.retryable,
      {
        goal: target,
        position: pos,
        attempts: recoveries,
        obstacle: lastObstacle,
        teleported: false,
      },
    );
  }
  if (failed.code === "NOT_CONNECTED") {
    haltPathfinder(bot, configureMovements(bot));
    return fail(
      "NOT_CONNECTED",
      `${failed.error}; at ${here} heading to ${fmt(target)}`,
      Date.now() - started,
    );
  }
  return fail(
    failed.code === "TIMEOUT" ? "TIMEOUT" : "STUCK",
    `${failed.error}; at ${here} heading to ${fmt(target)}; recoveries=${recoveries} obstacle=${lastObstacle}`,
    Date.now() - started,
    true,
  );
}

/** Off the last bit of a block beside a hole, back onto safe ground. */
async function stepBackFromEdge(
  bot: Bot,
  lastSafe: Vec3 | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const cell = cellToStepBackTo(bot, lastSafe);
  if (cell) await stepToStandingCell(bot, cell, signal, { maxDrop: 0 });
}

async function runGotoOnce(
  bot: Bot,
  goal: unknown,
  target: { x: number; y: number; z: number; range?: number },
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ActionResult<{ position: Vec3; distance: number }>> {
  const started = Date.now();
  pathAttempts += 1;
  if (options.signal?.aborted) return abortedResult(0);
  if (!bot.entity?.position) {
    return fail("NOT_CONNECTED", "Bot is not spawned", Date.now() - started);
  }
  const pf = configureMovements(bot);
  if (!bot.entity.onGround) {
    await waitUntilOnGround(bot, 8, options.signal);
  }
  // Called off, or dead, while it came down. Nobody would hear of that later, and the walk would begin all the same.
  if (options.signal?.aborted) return abortedResult(Date.now() - started);
  terrainMemory(bot).observeVisible(bot);
  let pathStatus = "running";
  routeEnds.delete(bot);
  let unsafePath = false;
  const originPos = {
    x: bot.entity.position.x,
    y: bot.entity.position.y,
    z: bot.entity.position.z,
  };
  let lastSafe = { ...originPos };
  let climbingAway = false;
  const stall = startStallWatch(bot, options.timeoutMs, options.signal, () => {
    const pos = bot.entity?.position;
    if (!pos) return undefined;
    if (Math.hypot(pos.x - lastSafe.x, pos.y - lastSafe.y, pos.z - lastSafe.z) > 16) {
      return "HAZARD_BLOCKED";
    }
    lastSafe = { x: pos.x, y: pos.y, z: pos.z };
    // In the air the body can still steer to safe ground. Letting go drops it straight down.
    if (bot.entity.onGround && cellIsUnsafeToEnter(bot, pos)) return "HAZARD_BLOCKED";
    const feetKind = classifyHazardName(
      bot.blockAt?.(new Vec3Class(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)))?.name,
    );
    if (feetKind === "lava" || feetKind === "magma" || feetKind === "fire") return "HAZARD_BLOCKED";
    if (climbingAway && !bot.entity.onGround) return undefined;
    const below = bot.blockAt?.(
      new Vec3Class(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z)),
    );
    if (classifyHazardName(below?.name) === "lava" || classifyHazardName(below?.name) === "magma") {
      return "HAZARD_BLOCKED";
    }
    if (pos.y < originPos.y - 1.6 && (target.y ?? pos.y) >= originPos.y - 0.2) {
      return "HAZARD_BLOCKED";
    }
    return undefined;
  });
  let pathLogged = false;
  const route = followRoute(bot, () => pf.setGoal(goal));
  const onUpdate = (result: { status?: string; path?: unknown[] }) => {
    if (result.status) pathStatus = result.status;
    if (!pathLogged && result.path && result.path.length > 0) {
      pathLogged = logChosenPath(result.path as { x: number; y: number; z: number }[], target);
    }
    if (result.path && result.path.length > 0) stall.markPathStarted();
    if (!result.path) return;
    const at = (result.path as Vec3[]).at(-1) ?? bot.entity?.position;
    if (result.status === "success" || !at) routeEnds.delete(bot);
    else {
      const cell = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
      routeEnds.set(bot, { at: cell, searchedAll: result.status === "noPath" });
    }
    const from = Math.floor((bot.entity?.position.y ?? originPos.y) + 0.01);
    climbingAway = climbsAway(bot, result.path as Vec3[]);
    // Its own cell, over lava, is what a body that climbs away leaves.
    const cells = climbingAway
      ? (result.path as Vec3[]).filter(({ y }) => Math.floor(y + 0.01) > from)
      : result.path;
    if (pathContainsUnsafeCell(bot, cells, originPos.y) || !route.accept(result.path as Vec3[])) {
      unsafePath = true;
      haltPathfinder(bot, pf);
      // The pathfinder would still take a step along the route it was about to return.
      result.path.length = 0;
    }
  };
  const pathBot = bot as Bot & {
    on(event: "path_update", listener: (result: { status?: string }) => void): Bot;
    removeListener(event: "path_update", listener: (result: { status?: string }) => void): Bot;
  };
  pathBot.on("path_update", onUpdate);

  const abort = () => {
    haltPathfinder(bot, pf);
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  activePaths += 1;
  setSprinting(pf, !isDescent(originPos, target));
  const gotoPromise = pf.goto(goal);

  try {
    await Promise.race([gotoPromise, stall.promise]);
  } catch (error) {
    abort();
    await gotoPromise.catch(() => undefined);
    await stepBackFromEdge(bot, route.lastSafe(), options.signal);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const duration = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    if (unsafePath || message === "HAZARD_BLOCKED") {
      const here = bot.entity?.position;
      const inHazard = Boolean(
        here &&
        (cellIsUnsafeToEnter(bot, here) ||
          classifyHazardName(
            bot.blockAt?.(new Vec3Class(Math.floor(here.x), Math.floor(here.y), Math.floor(here.z)))
              ?.name,
          ) ||
          classifyHazardName(
            bot.blockAt?.(
              new Vec3Class(Math.floor(here.x), Math.floor(here.y) - 1, Math.floor(here.z)),
            )?.name,
          )),
      );
      return fail(
        "HAZARD_BLOCKED",
        `path included an unverified fall or hazard cell heading to ${fmt(target)}`,
        duration,
        !inHazard,
        { goal: target, position: here },
      );
    }
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      return abortedResult(duration);
    }
    if (message === "NOT_CONNECTED" || !bot.entity?.position) {
      return fail("NOT_CONNECTED", `lost body heading to ${fmt(target)}`, duration);
    }
    const lower = message.toLowerCase();
    const end = bot.entity?.position;
    const traveled = end
      ? Math.hypot(end.x - originPos.x, end.y - originPos.y, end.z - originPos.z)
      : 0;
    if (traveled < 0.25 && message === "STUCK") {
      return fail(
        "NAV_NO_INITIAL_PROGRESS",
        `no initial progress heading to ${fmt(target)}`,
        duration,
        true,
      );
    }
    if (message === "NAV_NO_INITIAL_PROGRESS") {
      return fail(
        "NAV_NO_INITIAL_PROGRESS",
        `no initial progress heading to ${fmt(target)}`,
        duration,
        true,
      );
    }
    if (pathStatus === "noPath" || lower.includes("no path")) {
      return fail(
        "PATH_BLOCKED",
        `no walkable path to ${fmt(target)} without mining terrain`,
        duration,
        true,
      );
    }
    if (message === "STUCK") {
      pathStuck += 1;
      return fail("PATH_FAILED", `stuck heading to ${fmt(target)}`, duration, true);
    }
    if (lower.includes("timeout") || pathStatus === "timeout") {
      pathTimeout += 1;
      return fail("TIMEOUT", `moveTo timed out heading to ${fmt(target)}`, duration, true);
    }
    if (lower.includes("place") || lower.includes("scaffold")) {
      return fail(
        "PLACE_FAILED",
        `placement failure heading to ${fmt(target)}: ${message}`,
        duration,
        true,
      );
    }
    if (lower.includes("dig") || lower.includes("break")) {
      return fail(
        "DIG_FAILED",
        `dig failure heading to ${fmt(target)}: ${message}`,
        duration,
        true,
      );
    }
    if (lower.includes("stopped before")) {
      return fail("PATH_FAILED", `path interrupted heading to ${fmt(target)}`, duration, true);
    }
    return fail("PATH_FAILED", message, duration, true);
  } finally {
    stall.cancel();
    route.stop();
    setSprinting(pf, true);
    activePaths = Math.max(0, activePaths - 1);
    pathBot.removeListener("path_update", onUpdate);
    options.signal?.removeEventListener("abort", abort);
  }

  if (unsafePath) {
    haltPathfinder(bot, pf);
    await stepBackFromEdge(bot, route.lastSafe(), options.signal);
    const here = bot.entity?.position;
    const inHazard = Boolean(
      here &&
      (cellIsUnsafeToEnter(bot, here) ||
        classifyHazardName(
          bot.blockAt?.(new Vec3Class(Math.floor(here.x), Math.floor(here.y), Math.floor(here.z)))
            ?.name,
        ) ||
        classifyHazardName(
          bot.blockAt?.(
            new Vec3Class(Math.floor(here.x), Math.floor(here.y) - 1, Math.floor(here.z)),
          )?.name,
        )),
    );
    return fail(
      "HAZARD_BLOCKED",
      `path included an unverified fall or hazard cell heading to ${fmt(target)}`,
      Date.now() - started,
      !inHazard,
      { goal: target, position: here },
    );
  }

  const pos = bot.entity?.position;
  if (!pos) {
    return fail("NOT_CONNECTED", "Lost body during moveTo", Date.now() - started, true);
  }
  const current = { x: pos.x, y: pos.y, z: pos.z };
  const dist = distance(current, { x: target.x, y: target.y, z: target.z });
  if (!arrivalAccepted(current, { x: target.x, y: target.y, z: target.z }, target.range ?? 2)) {
    return fail(
      "VERIFY_FAILED",
      `goal unreachable; finished ${dist.toFixed(1)} from ${fmt(target)}`,
      Date.now() - started,
      true,
    );
  }
  registerOccupancy(bot.username, current);
  pathSuccess += 1;
  return ok({ position: current, distance: dist }, Date.now() - started);
}

function startStallWatch(
  bot: Bot,
  timeoutMs: number,
  signal?: AbortSignal,
  unsafe?: () => string | undefined,
): { promise: Promise<never>; cancel: () => void; markPathStarted: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stall: ReturnType<typeof setInterval> | undefined;
  let pathStarted = false;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    if (stall) clearInterval(stall);
    bot.removeListener("end", onLost);
    bot.removeListener("kicked", onLost);
  };
  const onLost = () => {
    cancel();
    rejectLost(new Error("NOT_CONNECTED"));
  };
  let rejectLost: (error: Error) => void = () => undefined;
  const promise = new Promise<never>((_, reject) => {
    rejectLost = reject;
    let last = bot.entity?.position
      ? { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }
      : undefined;
    let lastMove = Date.now();
    let progressed = false;
    timer = setTimeout(() => {
      cancel();
      reject(new Error("PATH_TIMEOUT"));
    }, timeoutMs);
    bot.once("end", onLost);
    bot.once("kicked", onLost);
    stall = setInterval(() => {
      const reason = unsafe?.();
      if (reason) {
        cancel();
        reject(new Error(reason));
        return;
      }
      const pos = bot.entity?.position;
      if (!pos) {
        cancel();
        reject(new Error("NOT_CONNECTED"));
        return;
      }
      if (!last) return;
      const now = { x: pos.x, y: pos.y, z: pos.z };
      if (movedEnough(last, now, 0.4)) {
        last = now;
        lastMove = Date.now();
        progressed = true;
      } else if (
        isMovementStall({
          activity: movementActivity(bot),
          pathStarted,
          progressed,
          msSinceMove: Date.now() - lastMove,
        }) &&
        !recoveryLock.has(bot)
      ) {
        cancel();
        reject(new Error(progressed ? "STUCK" : "NAV_NO_INITIAL_PROGRESS"));
      }
    }, 400);
    signal?.addEventListener(
      "abort",
      () => {
        cancel();
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
  return {
    promise,
    cancel,
    markPathStarted: () => {
      pathStarted = true;
    },
  };
}

function fmt(target: { x: number; y: number; z: number }): string {
  return `${target.x.toFixed(0)} ${target.y.toFixed(0)} ${target.z.toFixed(0)}`;
}

export async function followPlayer(
  bot: Bot,
  username: string,
  options: { range?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ActionResult<{ username: string; position: Vec3; doorsLeftOpen?: string[] }>> {
  return shuttingDoors(bot, () => follow(bot, username, options));
}

async function follow(
  bot: Bot,
  username: string,
  options: { range?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<ActionResult<{ username: string; position: Vec3 }>> {
  const started = Date.now();
  const range = options.range ?? 3;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const entity = bot.players[username]?.entity;
  if (!entity) {
    return fail(
      "PLAYER_NOT_FOUND",
      `Player ${username} is not loaded nearby`,
      Date.now() - started,
      true,
    );
  }
  const pf = configureMovements(bot);
  const goal = new goals.GoalFollow(entity, range);
  const abort = () => {
    haltPathfinder(bot, pf);
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([
      pf.goto(goal),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("FOLLOW_TIMEOUT")), timeoutMs);
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }),
    ]);
  } catch (error) {
    const duration = Date.now() - started;
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      abort();
      return abortedResult(duration);
    }
    if (!bot.players[username]) {
      abort();
      return fail("ENTITY_REMOVED", entityGoneMessage("ENTITY_REMOVED", username), duration, true);
    }
    const live = bot.players[username]?.entity;
    const presence = classifyEntityPresence(bot.entities, live);
    if (presence === "TARGET_DEAD" || presence === "ENTITY_REMOVED") {
      abort();
      return fail(presence, entityGoneMessage(presence, username), duration, true);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("FOLLOW_TIMEOUT")) {
      return fail("TIMEOUT", `follow ${username} timed out`, duration, true);
    }
    if (message.toLowerCase().includes("no path")) {
      return fail("PATH_BLOCKED", message, duration, true);
    }
    return fail("PATH_FAILED", message, duration, true);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
  const pos = bot.entity?.position;
  if (!pos) {
    return fail("NOT_CONNECTED", "Lost body while following", Date.now() - started, true);
  }
  return ok({ username, position: { x: pos.x, y: pos.y, z: pos.z } }, Date.now() - started);
}

export function startFollowing(
  bot: Bot,
  username: string,
  range = 3,
): ActionResult<{ username: string }> {
  const started = Date.now();
  const entity = bot.players[username]?.entity;
  if (!entity) {
    return fail(
      "PLAYER_NOT_FOUND",
      `Player ${username} is not loaded nearby`,
      Date.now() - started,
      true,
    );
  }
  const pf = configureMovements(bot);
  pf.setGoal(new goals.GoalFollow(entity, range), true);
  return ok({ username }, Date.now() - started);
}

export function vec3Like(x: number, y: number, z: number): Vec3Class {
  return new Vec3Class(x, y, z);
}
