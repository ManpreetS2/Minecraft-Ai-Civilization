export const ERROR_CODES = [
  "COMMAND_UNAVAILABLE",
  "EMPTY_MESSAGE",
  "NOT_CONNECTED",
  "DUPLICATE_BODY",
  "TIMEOUT",
  "CANCELLED",
  "PATH_BLOCKED",
  "PATH_FAILED",
  "VERIFY_FAILED",
  "PLAYER_NOT_FOUND",
  "ENTITY_NOT_FOUND",
  "ENTITY_REMOVED",
  "TARGET_DEAD",
  "BLOCK_NOT_FOUND",
  "ITEM_NOT_FOUND",
  "INVENTORY_FULL",
  "INVENTORY_MISSING",
  "ITEM_RESERVED",
  "DROP_FAILED",
  "PICKUP_FAILED",
  "TRANSFER_INCOMPLETE",
  "RECIPIENT_FULL",
  "CRAFT_FAILED",
  "NO_RECIPE",
  "NO_CRAFTING_TABLE",
  "NEED_WORKSTATION",
  "PURPOSELESS_PLACEMENT",
  "STUCK",
  "TARGET_GONE",
  "TARGET_CHANGED",
  "ACTION_PREEMPTED",
  "CONTAINER_BUSY",
  "CONTAINER_NOT_FOUND",
  "DEPOSIT_FAILED",
  "WITHDRAW_FAILED",
  "DIG_FAILED",
  "PLACE_FAILED",
  "EQUIP_FAILED",
  "EAT_FAILED",
  "NO_FOOD",
  "FOOD_NOT_FOUND",
  "FOOD_NOT_ACQUIRED",
  "RESOURCE_NOT_ACQUIRED",
  "UNSUPPORTED_ACTION",
  "NO_BED",
  "SLEEP_FAILED",
  "ATTACK_FAILED",
  "FLEE_FAILED",
  "KICKED",
  "DEAD",
  "HOSTILE_NEARBY",
  "INTERRUPTED",
  "INTERRUPTED_BY_THREAT",
  "INVALID_ARGUMENT",
  "MISSING_INGREDIENT",
  "MISSING_TOOL",
  "PREREQUISITE_MISSING",
  "UNKNOWN_RECIPE",
  "UNKNOWN_ITEM",
  "NOT_SLEEP_TIME",
  "BED_OCCUPIED",
  "BED_MISSING",
  "BED_UNREACHABLE",
  "INTERACTION_FAILED",
  "TARGET_UNREACHABLE",
  "NO_INTERACTION_POSITION",
  "NAV_NO_INITIAL_PROGRESS",
  "WORLD_CHANGED",
  "BLOCK_PLACEMENT_FAILED",
  "CONTAINER_UNREACHABLE",
  "MISSING_FUEL",
  "WORKSTATION_UNAVAILABLE",
  "TRADE_UNAVAILABLE",
  "TRADE_INPUT_MISSING",
  "LADDER_FAILED",
  "BUILD_BLOCKED",
  "SITE_UNSUITABLE",
  "ENTRANCE_BLOCKED",
  "INTERIOR_UNREACHABLE",
  "DOOR_LEFT_OPEN",
  "ROOF_INCOMPLETE",
  "WORKSTATION_UNREACHABLE",
  "STRUCTURE_INCOMPLETE",
  "ENTITY_ESCAPED",
  "CROP_IMMATURE",
  "UNSAFE_EXCAVATION",
  "SEARCH_EXHAUSTED",
  "HAZARD_BLOCKED",
  "ACCESS_DENIED",
  "CLAIM_CONFLICT",
  "HOME_MISSING",
  "HOME_INACCESSIBLE",
  "CURFEW_STOP",
  "SMELT_FAILED",
  "LLM_UNAVAILABLE",
  "LLM_INVALID_OUTPUT",
  "LLM_TIMEOUT",
  "DATABASE_ERROR",
  "UNKNOWN",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ActionSuccess<T> = {
  success: true;
  data: T;
  durationMs: number;
};

export type ActionFailure = {
  success: false;
  code: ErrorCode;
  error: string;
  durationMs: number;
  retryable: boolean;
  details?: Record<string, unknown>;
};

export type ActionResult<T = unknown> = ActionSuccess<T> | ActionFailure;

export function ok<T>(data: T, durationMs: number): ActionSuccess<T> {
  return { success: true, data, durationMs };
}

export function fail(
  code: ErrorCode,
  error: string,
  durationMs: number,
  retryable = false,
  details?: Record<string, unknown>,
): ActionFailure {
  return { success: false, code, error, durationMs, retryable, details };
}

export function isOk<T>(result: ActionResult<T>): result is ActionSuccess<T> {
  return result.success;
}
