import type { OwnSighting, Sighting, Surroundings } from "@civ/shared";
import { z } from "zod";
import { GOALS, type Goal } from "./goals.js";
import { normalizeDecisionInput } from "./normalize.js";

export { GOALS, type Goal };

const spokenMessage = z.string().trim().min(1).max(200);

/**
 * SEC-001: what a citizen may choose to say. Only content and a target NAME are model-supplied. The sender, the
 * community and the source event id are resolved by the runtime; any such field a model adds is stripped here.
 */
export const CommunicationIntentSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("say"),
    message: spokenMessage,
    toCitizen: z.string().min(1).max(64).optional(),
  }),
  z.object({ kind: z.literal("announce_to_community"), message: spokenMessage }),
  z.object({
    kind: z.literal("share_bulletin_line"),
    bulletinLine: z.number().int().min(1).max(64),
    toCitizen: z.string().min(1).max(64),
    message: spokenMessage,
  }),
]);

export type CommunicationIntent = z.infer<typeof CommunicationIntentSchema>;

export const DecisionSchema = z.object({
  goal: z.enum(GOALS),
  priority: z.number().min(0).max(1),
  reason: z.string().min(1).max(280),
  targetCitizenId: z.string().optional(),
  /** Item or block name a goal uses (give_item, craft_tools). */
  targetResource: z.string().max(64).optional().catch(undefined),
  /** How many of that item. */
  targetCount: z.number().int().min(1).max(64).optional().catch(undefined),
  /** Optional and voluntary. A malformed intent is dropped; it never invalidates the goal decision. */
  communication: CommunicationIntentSchema.optional().catch(undefined),
});

export type HighLevelDecision = z.infer<typeof DecisionSchema>;

export const CognitionDecisionSchema = z.object({
  goal: z.enum(GOALS),
  priority: z.number().min(0).max(1),
  reason: z.string().min(1).max(280),
  targetCitizenId: z.string().min(1).optional(),
  targetProjectId: z.string().min(1).optional(),
  targetResource: z.string().min(1).optional(),
  uncertainty: z.number().min(0).max(1).optional(),
});

export type CognitionDecision = z.infer<typeof CognitionDecisionSchema>;

export type ActionOutcomeReceipt = {
  task: string;
  action: string;
  success: boolean;
  /** The action worked, but its task is not done yet. */
  unfinished?: boolean;
  /** Why software ended the choice before it was finished. */
  stopped?: string;
  code?: string;
  collected?: number;
  /** The item a craft was for. */
  made?: string;
  /** The item the choice named. */
  named?: string;
  /** How often in a row this task has failed, this time included. */
  failures?: number;
};

export type CognitionPrompt = {
  citizenName: string;
  health?: number;
  hunger?: number;
  /** The citizen's own community id, or "none". Absent where there are no communities. */
  community?: string;
  /** Names of the other current members of the citizen's own community. Absent for a citizen in none. */
  communityMembers?: readonly string[];
  /** Whole blocks on every side of the body. */
  closedIn?: boolean;
  /** How often in a row it has chosen to rest, and for how many minutes. */
  resting?: { times: number; minutes: number };
  /** Goals that cannot succeed for this citizen as things stand, whatever it does with them: not offered. */
  unavailableGoals?: readonly string[];
  /** Its community has a building with a chest its members share, or it may start one. */
  groupBuildings?: boolean;
  occupation?: string;
  inventory: string[];
  settlementNeeds: string[];
  memories: string[];
  /** Names of the citizens in sight. */
  nearbyCitizens: string[];
  /** What the citizen can see right now; replaces the bare list of names in the text. */
  surroundings?: Surroundings;
  /** The citizen's own recorded chests, beds and farm plots it still believes in, nearest first. */
  ownPlaces?: OwnSighting[];
  /** Of the 36 places for things it carries, how many are taken. */
  usedSlots?: number;
  /** The house it is building or has built for itself. Null when no block of one stands. */
  ownShelter?: null | { placed: number; total: number; finished: boolean; at: Sighting };
  /** Latest executed model choice; never overwritten by an automatic action. */
  lastChosenActionOutcome?: ActionOutcomeReceipt;
  /** Latest non-model action, plus the number since the chosen receipt (or since recording began). */
  lastAutomaticActionOutcome?: ActionOutcomeReceipt & {
    source: "reflex" | "planner" | "human directive";
    count: number;
  };
  gameFacts?: string[];
  /** Neutral personality tendency text (optional; never imperative commands). */
  personalityContext?: string;
  /** Perspective-authorized public bulletin text (optional). */
  bulletin?: string;
  /** Shared demo survival objective when three-citizen profile is active. */
  sharedObjective?: string;
  /** SEC-001: neutral description of the optional communication field (community mode only). */
  communicationGuide?: string;
};

export type CognitionProvider = {
  readonly name: string;
  decide(prompt: CognitionPrompt, timeoutMs?: number): Promise<HighLevelDecision>;
};

export function validateDecision(input: unknown): HighLevelDecision {
  // This branch rejects non-numeric priority labels ("high") instead of mapping them; normalize.ts would map them.
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const priority = (input as Record<string, unknown>).priority;
    if (typeof priority === "string" && !/^-?\d+(\.\d+)?$/.test(priority.trim())) {
      throw new Error("priority must be numeric");
    }
  }
  return DecisionSchema.parse(normalizeDecisionInput(input));
}

/**
 * For model output on its way to logs. A schema error quotes the rejected value, and a model can put anything there,
 * including text from its private prompt. Other validation errors name only allowlisted fields.
 */
export function validateDecisionForLogging(input: unknown): HighLevelDecision {
  try {
    return validateDecision(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      // Only names from the schema itself: unknown fields are dropped, not reported.
      const fields = [...new Set(error.issues.map((issue) => String(issue.path[0] ?? "reply")))];
      throw new Error(`model output failed decision validation (${fields.join(", ")})`);
    }
    throw error;
  }
}

export function validateCognitionDecision(input: unknown): CognitionDecision {
  const parsed = CognitionDecisionSchema.parse(normalizeDecisionInput(input));
  if (
    (parsed.goal === "socialize" ||
      parsed.goal === "assist_citizen" ||
      parsed.goal === "help_citizen") &&
    !parsed.targetCitizenId
  ) {
    throw new Error("Social goals require targetCitizenId");
  }
  return parsed;
}

export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < 0) {
    throw new Error("No JSON object in model output");
  }
  const raw = text.slice(start, end + 1);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Garbage JSON in model output");
  }
}

export { normalizeDecisionInput, normalizeGoal } from "./normalize.js";
