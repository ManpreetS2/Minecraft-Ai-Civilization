import type { LastOutcome, PlannedTask } from "./planner.js";

/** Matches task-recovery RETRYABLE_FAILURE_LIMIT without requiring that WIP module at commit time. */
export const FAILURE_BACKOFF_STREAK = 3;

/** Codes that mean the same physical attempt should not be re-issued immediately. */
export const FOOD_SEARCH_EXHAUSTED_CODES = new Set(["FOOD_NOT_FOUND", "SEARCH_EXHAUSTED"]);

export const HOME_ROUTE_BLOCKED_CODES = new Set([
  "STUCK",
  "TIMEOUT",
  "PATH_BLOCKED",
  "BED_UNREACHABLE",
  "INTERIOR_UNREACHABLE",
  "NAV_NO_INITIAL_PROGRESS",
]);

export function isAcquireFoodTask(task?: string, action?: string): boolean {
  return task === "acquire_food" || task === "gather_food" || action === "gatherFood";
}

export function isSleepAtHomeTask(task?: string, action?: string): boolean {
  return task === "sleep_at_home" || action === "sleep";
}

/**
 * Hunger reflex must not re-issue gatherFood forever after an honest search miss.
 * Day 2: ~362 identical FOOD_NOT_FOUND loops because reflex short-circuited backoff.
 */
export function shouldBackoffFoodSearch(last: LastOutcome | undefined): boolean {
  if (!last || last.success) return false;
  if (!isAcquireFoodTask(last.task, last.action)) return false;
  if (!last.code || !FOOD_SEARCH_EXHAUSTED_CODES.has(last.code)) return false;
  return last.streak >= FAILURE_BACKOFF_STREAK;
}

/**
 * Curfew bedtime must not re-issue the identical blocked home route forever.
 * Day 2: 19× sleep_at_home STUCK/TIMEOUT on crafting_table ~27 blocks from bed.
 */
export function shouldBackoffHomeSleepRoute(last: LastOutcome | undefined): boolean {
  if (!last || last.success) return false;
  if (!isSleepAtHomeTask(last.task, last.action)) return false;
  if (!last.code || !HOME_ROUTE_BLOCKED_CODES.has(last.code)) return false;
  return last.streak >= FAILURE_BACKOFF_STREAK;
}

export function foodSearchBackoffReason(last: LastOutcome): string {
  return `Food search exhausted ${last.streak}× (${last.code}); not inventing food — backing off`;
}

/**
 * Backoff suppresses the identical exhausted gatherFood loop.
 * New environmental evidence (animals, farm, fishable shore) is a different
 * acquisition path and must remain eligible.
 */
export function foodSearchHasAlternateOpportunity(facts: {
  animalsNearby: boolean;
  canFish: boolean;
  farmReachable: boolean;
}): boolean {
  return facts.animalsNearby || facts.canFish || facts.farmReachable;
}

export function homeSleepBackoffReason(last: LastOutcome): string {
  const obstacle =
    typeof last.error === "string" && /obstacle=([^\s;]+)/.test(last.error)
      ? last.error.match(/obstacle=([^\s;]+)/)?.[1]
      : undefined;
  return obstacle
    ? `Home/sleep route blocked ${last.streak}× (${last.code}, obstacle=${obstacle}); not retrying the identical path`
    : `Home/sleep route blocked ${last.streak}× (${last.code}); not retrying the identical path`;
}

/** Older saved outcomes lack condition keys but their recorded cook streak is still useful. */
export function shouldBackoffCooking(last: LastOutcome | undefined): boolean {
  return Boolean(last && !last.success && (last.task === "smelt_item" || last.action === "smeltItem") &&
    last.code && !["CANCELLED", "INTERRUPTED", "CURFEW_STOP", "NOT_SLEEP_TIME"].includes(last.code) &&
    last.streak >= FAILURE_BACKOFF_STREAK);
}

export type CookingFailure = {
  conditions: string;
  attempts: number;
  retryAfter: number;
};

export function furnaceRetryKey(dimension: string | undefined, target: { x: number; y: number; z: number }): string {
  return JSON.stringify([(dimension ?? "overworld").replace(/^minecraft:/, ""), target.x, target.y, target.z]);
}

/** Old records appended raw and fuel stock to the same four workstation fields. */
export function cookingFailureMatches(failure: CookingFailure, key: string): boolean {
  if (failure.conditions === key) return true;
  try {
    const fields: unknown = JSON.parse(failure.conditions);
    if (!Array.isArray(fields) || (fields.length !== 4 && fields.length !== 6)) return false;
    const [dimension, x, y, z] = fields;
    if ((dimension !== null && typeof dimension !== "string") || ![x, y, z].every(Number.isFinite)) return false;
    return furnaceRetryKey(dimension ?? undefined, { x, y, z }) === key;
  } catch {
    return false;
  }
}

export const COOK_RETRY_DELAY_MS = 60_000;
const MAX_COOK_FAILURES = 16;

export function nextCookingFailures(
  plan: PlannedTask, complete: boolean, failed: boolean, previous: LastOutcome | undefined,
): CookingFailure[] | undefined {
  const failures = previous?.cookingFailures;
  const conditions = plan.cookingConditions;
  if (plan.action !== "smeltItem" || !conditions) return failures;
  const remaining = (failures ?? []).filter((failure) => !cookingFailureMatches(failure, conditions));
  if (complete) return remaining.length ? remaining : undefined;
  if (!failed) return failures;
  const priorAttempts = Math.max(0, ...(failures ?? []).filter((failure) => cookingFailureMatches(failure, conditions)).map((failure) => failure.attempts));
  const attempts = Math.min(priorAttempts + 1, FAILURE_BACKOFF_STREAK);
  const retryAfter = attempts === FAILURE_BACKOFF_STREAK ? Date.now() + COOK_RETRY_DELAY_MS : 0;
  return [...remaining, { conditions, attempts, retryAfter }].slice(-MAX_COOK_FAILURES);
}

/** Hunt/gather attack failures that must not spin forever while the same animal remains in sight (E3). */
export const HUNT_FAILURE_CODES = new Set([
  "ENTITY_ESCAPED",
  "ATTACK_FAILED",
  "ENTITY_NOT_FOUND",
  "FOOD_NOT_ACQUIRED",
]);

/** Permanent: stock bodies lack trusted prey→drop attribution; do not re-select hunt every tick. */
export const HUNT_ATTRIBUTION_UNAVAILABLE_CODE = "COMMAND_UNAVAILABLE" as const;

export function isHuntOrGatherFoodTask(task?: string, action?: string): boolean {
  return (
    task === "hunt_animal" ||
    task === "acquire_food" ||
    task === "gather_food" ||
    action === "huntAnimal" ||
    action === "gatherFood"
  );
}

/**
 * After repeated hunt/gather failures, stop re-selecting the same attack path every tick.
 * Distinct from FOOD_NOT_FOUND land-search exhaustion (which may unlock hunt when animals appear).
 */
export function shouldBackoffHunting(last: LastOutcome | undefined): boolean {
  if (!last || last.success) return false;
  if (!isHuntOrGatherFoodTask(last.task, last.action)) return false;
  if (
    last.action === "huntAnimal" &&
    last.code === HUNT_ATTRIBUTION_UNAVAILABLE_CODE
  ) {
    return true;
  }
  if (!last.code || !HUNT_FAILURE_CODES.has(last.code)) return false;
  return last.streak >= FAILURE_BACKOFF_STREAK;
}

export function huntBackoffReason(last: LastOutcome): string {
  return `Hunt/gather failed ${last.streak}× (${last.code}); not re-attacking the same visible prey without a strategy change`;
}

/** Environmental / site failures on an owned starter shelter — not authorization denials. */
export const OWNED_SHELTER_DEFERRAL_CODES = new Set([
  "BLOCK_NOT_FOUND",
  "BUILD_BLOCKED",
  "SITE_UNSUITABLE",
  "ITEM_NOT_FOUND",
  "HAZARD_BLOCKED",
  "NOT_CONNECTED",
]);

const MODEL_ALTERNATIVE_WHILE_SHELTER_BLOCKED = new Set([
  "gatherFood",
  "mineBlock",
  "obtainItem",
  "eatFood",
  "observeNearby",
  "fishShore",
  "huntAnimal",
  "depositItems",
  "smeltItem",
]);

/**
 * An owned in-progress shelter must not pin the citizen to buildShelter every tick when
 * construction is environmentally blocked and the model chose a legitimate alternative.
 */
export function shouldDeferOwnedShelterForModelAlternative(
  last: LastOutcome | undefined,
  modelAction: string | undefined,
  constructionPlaced?: number,
): boolean {
  if (!modelAction || modelAction === "buildShelter") return false;
  if (!MODEL_ALTERNATIVE_WHILE_SHELTER_BLOCKED.has(modelAction)) return false;

  const stall = last?.ownedShelterStall;
  if (stall) {
    if ((constructionPlaced ?? 0) > stall.placed) return false;
    return true;
  }

  if (!last || last.success) return false;
  if (last.action !== "buildShelter" && last.task !== "build_shelter") return false;
  if (!last.code || !OWNED_SHELTER_DEFERRAL_CODES.has(last.code)) return false;
  return true;
}
