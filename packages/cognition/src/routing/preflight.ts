import { z } from "zod";
import { CLAUDE_ALLOWED_MODELS, hasCloudModelPrice, OPENAI_ALLOWED_MODELS } from "../cloud-prices.js";
import type { CognitionPrompt } from "../schema.js";
import type { CitizenAssignment, CitizenProviderRegistry, CitizenSessionStore, CredentialRef } from "./citizen-registry.js";
import {
  isClaudeApiKeyFormat,
  isOpenAiApiKeyFormat,
  PaidRequestGate,
  PAID_RUN_APPROVAL_ENV,
  type PaidRequestApproval,
} from "./paid-request-gate.js";

import { resolveSourceProvenance, type SourceProvenance } from "./source-provenance.js";

const fallbackSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("heuristic") }).strict(),
  z.object({ kind: z.literal("loopback-ollama"), host: z.string().min(1), model: z.string().min(1) }).strict(),
]);

const assignmentSchema = z
  .object({
    citizenId: z.string().min(1).max(64),
    citizenName: z.string().min(1).max(64),
    family: z.enum(["gpt", "claude"]),
    model: z.string().min(1),
    /** The name of an environment variable. A credential value here would be stored in configuration. */
    credential: z.object({ env: z.string().regex(/^[A-Z][A-Z0-9_]*$/) }).strict(),
    timeoutMs: z.number().int().positive(),
    maxInputTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    maxRetries: z.number().int().min(0).max(2),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    limits: z
      .object({ maxRequests: z.number().int().nonnegative().optional(), spendAllowanceUsd: z.number().nonnegative().optional() })
      .strict()
      .optional(),
    fallback: fallbackSchema.optional(),
  })
  .strict();

/** Strict: an unknown field is an error, so a misspelled limit cannot silently mean no limit. */
export function parseCitizenAssignments(json: string): CitizenAssignment[] {
  return z.array(assignmentSchema).min(1).max(64).parse(JSON.parse(json));
}

export type PreflightReport = {
  ready: boolean;
  /** Plain statements. Credential values never appear; only the names of environment variables. */
  problems: string[];
  citizens: Array<{ citizenId: string; family: string; model: string; credentialPresent: boolean }>;
  /** True unless paid requests were deliberately enabled. Nothing in preflight sends a request. */
  paidRequestsDisabled: boolean;
};

/**
 * Checks a planned configuration without building a provider or sending anything. Default outcome for a machine with
 * no credentials is a list of problems, and paid requests stay disabled.
 */
export function preflightCitizenAssignments(args: {
  assignments: readonly CitizenAssignment[];
  resolveSecret: (ref: CredentialRef) => string | undefined;
  allowPaidRequests?: boolean;
  hasClaudeTransport?: boolean;
}): PreflightReport {
  const problems: string[] = [];
  const seen = new Set<string>();
  const families = new Set<string>();
  const citizens = args.assignments.map((assignment) => {
    const { citizenId, family, model, credential } = assignment;
    if (seen.has(citizenId)) problems.push(`${citizenId}: assigned twice`);
    seen.add(citizenId);
    families.add(family);
    const allowed: readonly string[] = family === "gpt" ? OPENAI_ALLOWED_MODELS : CLAUDE_ALLOWED_MODELS;
    if (!allowed.includes(model)) problems.push(`${citizenId}: '${model}' is not an allowed ${family} model`);
    else if (!hasCloudModelPrice(model)) problems.push(`${citizenId}: no configured price for '${model}'`);
    const secret = args.resolveSecret(credential);
    const credentialPresent = Boolean(secret?.trim());
    if (!credentialPresent) problems.push(`${citizenId}: credential ${credential.env} is not set`);
    else if (family === "claude" && !isClaudeApiKeyFormat(secret)) {
      problems.push(`${citizenId}: credential ${credential.env} is not a Claude Console API key`);
    }
    if (family === "claude" && !args.hasClaudeTransport) problems.push(`${citizenId}: no Claude transport is available`);
    return { citizenId, family, model, credentialPresent };
  });
  if (!args.allowPaidRequests) problems.push("paid requests are disabled");
  if (citizens.length > 0 && !(families.has("gpt") && families.has("claude"))) {
    problems.push("the experiment needs at least one GPT and one Claude citizen");
  }
  return { ready: problems.length === 0, problems, citizens, paidRequestsDisabled: !args.allowPaidRequests };
}

/** A live smoke check is deliberately small: one decision per citizen, under this ceiling. */
export const LIVE_SMOKE_MAX_SPEND_USD = 0.25;

/** Must come from the owner for one specific run. The reference is recorded, not interpreted. */
export type LiveSmokeAuthorization = {
  ownerApprovalReference: string;
  /** Must repeat the registry's run ID, so an approval cannot be reused by a later run. */
  runId: string;
  maxSpendUsd: number;
};

export type LiveSmokeResult = {
  ownerApprovalReference: string;
  runId: string;
  citizens: Array<{ citizenId: string; family: string; model: string; ok: boolean; goal?: string; failure?: string }>;
  accounting: ReturnType<CitizenProviderRegistry["accounting"]>;
};

/** Why this smoke check may not run, or undefined. Never throws, so a caller can report it. */
export function liveSmokeRefusal(
  authorization: LiveSmokeAuthorization | undefined,
  registry: Pick<CitizenProviderRegistry, "accounting">,
  runId: string,
): string | undefined {
  if (!authorization?.ownerApprovalReference?.trim()) return "no owner approval reference was supplied";
  if (authorization.runId !== runId) return "the owner approval is for a different run";
  const limit = authorization.maxSpendUsd;
  if (!Number.isFinite(limit) || limit <= 0 || limit > LIVE_SMOKE_MAX_SPEND_USD) {
    return `the smoke ceiling must be above 0 and at most $${LIVE_SMOKE_MAX_SPEND_USD}`;
  }
  const { spendAllowanceUsd, spendUsd, heldUsd, requestsUsed } = registry.accounting().experiment;
  if (spendAllowanceUsd > limit) return "the experiment allowance is above the approved smoke ceiling";
  if (spendUsd > 0 || heldUsd > 0 || requestsUsed > 0) return "the registry has already been used";
  return undefined;
}

/**
 * The interface for a later real-provider check. It is transport-agnostic: offline tests drive it with scripted replies.
 * Nothing in this repository calls it with real credentials, and doing so needs separate owner permission.
 */
export async function runLiveSmoke(args: {
  registry: CitizenProviderRegistry;
  runId: string;
  authorization: LiveSmokeAuthorization | undefined;
  promptFor: (citizenId: string) => CognitionPrompt;
}): Promise<LiveSmokeResult> {
  const refusal = liveSmokeRefusal(args.authorization, args.registry, args.runId);
  if (refusal) throw new Error(`live smoke refused: ${refusal}`);
  const citizens = await Promise.all(
    args.registry.citizenIds().map(async (citizenId) => {
      const session = args.registry.providerFor(citizenId);
      const identity = { citizenId, family: session.family, model: session.assignment.model };
      try {
        const decision = await session.decide(args.promptFor(citizenId));
        return { ...identity, ok: true, goal: decision.goal };
      } catch (error) {
        return { ...identity, ok: false, failure: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  return {
    ownerApprovalReference: args.authorization!.ownerApprovalReference,
    runId: args.runId,
    citizens,
    accounting: args.registry.accounting(),
  };
}

export type ProviderPreflightOptions = {
  runId?: string;
  assignments?: readonly CitizenAssignment[];
  resolveSecret?: (ref: CredentialRef) => string | undefined;
  approval?: PaidRequestApproval;
  env?: Record<string, string | undefined>;
  sessionStore?: CitizenSessionStore;
  maxRequestsPerRun?: number;
  spendAllowanceUsd?: number;
  maxConcurrency?: number;
  allowPaidRequests?: boolean;
  hasClaudeTransport?: boolean;
  now?: () => Date;
  syntheticFixtures?: boolean;
  fakeLive?: boolean;
};

export type ProviderPreflightReport = SourceProvenance & {
  ready: boolean;
  verdict: "READY" | "BLOCKED" | "NOT_APPROVED" | "NOT_READY";
  environment: "offline_simulated";
  disclaimer: string;
  syntheticFixtures?: boolean;
  mode?: string;
  dryRun?: boolean;
  citizens: Array<{
    citizenId: string;
    citizenName: string;
    family: string;
    model: string;
    credentialEnv: string;
    credentialPresent: boolean;
    credentialFormatValid: boolean;
    hasConfiguredPrice: boolean;
  }>;
  gate: {
    approved: boolean;
    approvalPresent: boolean;
    runIdMatches: boolean;
    expired: boolean;
    maxRequests: number;
    refusalReason?: string;
  };
  budgets: {
    budgetPresent: boolean;
    persistentStoreConfigured: boolean;
    spendAllowanceUsd?: number;
    maxRequestsPerRun?: number;
    maxConcurrency?: number;
  };
  revocation: {
    revocationFunctional: boolean;
  };
  problems: string[];
};

export function validateProviderReadinessPreflight(
  options: ProviderPreflightOptions = {},
): ProviderPreflightReport {
  const problems: string[] = [];
  const assignments = options.assignments ?? [];
  const env = options.env ?? process.env;
  const resolveSecret = options.resolveSecret ?? ((ref) => env[ref.env]);
  const now = options.now ?? (() => new Date());
  const runId = options.runId ?? options.approval?.runId ?? "unspecified-run";

  const isFakeLive = Boolean(options.fakeLive || options.syntheticFixtures);
  // 1. Citizen separation & configuration
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenEnv = new Set<string>();
  let gptCount = 0;
  let claudeCount = 0;

  if (assignments.length < 2) {
    problems.push("The configuration must define at least two distinct citizens");
  }

  const citizens = assignments.map((assignment) => {
    const { citizenId, citizenName, family, model, credential } = assignment;
    if (seenIds.has(citizenId)) problems.push(`${citizenId}: duplicate citizen ID`);
    seenIds.add(citizenId);

    if (seenNames.has(citizenName)) problems.push(`${citizenName}: duplicate citizen name`);
    seenNames.add(citizenName);

    const isEnvNameValid = typeof credential?.env === "string" && /^[A-Z][A-Z0-9_]*$/.test(credential.env);
    const envLabel = isEnvNameValid ? credential.env : "<invalid_env_name>";
    if (!isEnvNameValid) {
      problems.push(`${citizenId}: credential variable name is malformed (must match ^[A-Z][A-Z0-9_]*$)`);
    } else if (seenEnv.has(credential.env)) {
      problems.push(`${citizenId}: shares credential environment variable ${credential.env} with another citizen`);
    }
    if (isEnvNameValid) seenEnv.add(credential.env);

    if (
      typeof assignment.timeoutMs !== "number" ||
      !Number.isSafeInteger(assignment.timeoutMs) ||
      assignment.timeoutMs < 1000 ||
      assignment.timeoutMs > 120_000
    ) {
      problems.push(`${citizenId}: timeoutMs must be an integer between 1,000 and 120,000 ms`);
    }
    if (
      typeof assignment.maxRetries !== "number" ||
      !Number.isSafeInteger(assignment.maxRetries) ||
      assignment.maxRetries < 0 ||
      assignment.maxRetries > 5
    ) {
      problems.push(`${citizenId}: maxRetries must be an integer between 0 and 5`);
    }
    if (
      typeof assignment.maxInputTokens !== "number" ||
      !Number.isSafeInteger(assignment.maxInputTokens) ||
      assignment.maxInputTokens <= 0 ||
      assignment.maxInputTokens > 272_000
    ) {
      problems.push(`${citizenId}: maxInputTokens must be a positive integer <= 272,000`);
    }
    if (
      typeof assignment.maxOutputTokens !== "number" ||
      !Number.isSafeInteger(assignment.maxOutputTokens) ||
      assignment.maxOutputTokens <= 0 ||
      assignment.maxOutputTokens > 16_000
    ) {
      problems.push(`${citizenId}: maxOutputTokens must be a positive integer <= 16,000`);
    }

    if (family === "gpt") gptCount += 1;
    if (family === "claude") claudeCount += 1;

    const allowed = family === "gpt" ? OPENAI_ALLOWED_MODELS : CLAUDE_ALLOWED_MODELS;
    const isModelAllowed = (allowed as readonly string[]).includes(model);
    if (!isModelAllowed) {
      problems.push(`${citizenId}: '${model}' is not an allowed ${family} model`);
    }

    const hasPrice = hasCloudModelPrice(model);
    if (!hasPrice) {
      problems.push(`${citizenId}: no configured price for '${model}'`);
    }

    if (model === "gpt-6-luna" && !assignment.effort) {
      problems.push(`${citizenId}: gpt-6-luna requires an explicit reasoning effort`);
    }

    // Secret validation (strictly format/presence only; value is NEVER logged or added to problem strings)
    const secret = isEnvNameValid ? resolveSecret(credential) : undefined;
    const credentialPresent = Boolean(secret?.trim());
    let credentialFormatValid = false;

    if (!credentialPresent) {
      problems.push(`${citizenId}: credential ${envLabel} is not set`);
    } else {
      const isKeySynthetic = Boolean(secret && /synthetic/i.test(secret));
      if (isKeySynthetic && !isFakeLive) {
        problems.push(`${citizenId}: credential ${envLabel} is synthetic and cannot authorize real paid network dispatch`);
        credentialFormatValid = false;
      } else if (family === "gpt") {
        credentialFormatValid = isOpenAiApiKeyFormat(secret);
        if (!credentialFormatValid) {
          problems.push(`${citizenId}: credential ${envLabel} does not match required OpenAI Platform API key format`);
        }
      } else if (family === "claude") {
        credentialFormatValid = isClaudeApiKeyFormat(secret);
        if (!credentialFormatValid) {
          problems.push(`${citizenId}: credential ${envLabel} does not match required Claude Console API key format`);
        }
      }
    }

    return {
      citizenId,
      citizenName,
      family,
      model,
      credentialEnv: isEnvNameValid ? credential.env : "<invalid>",
      credentialPresent,
      credentialFormatValid,
      hasConfiguredPrice: hasPrice,
    };
  });

  if (assignments.length >= 2 && (gptCount === 0 || claudeCount === 0)) {
    problems.push("Preflight requires at least one GPT and one Claude citizen for separate dual-family validation");
  }

  // 2. Run Approval & Gate checks
  let gateApproved = false;
  let gateRefusal: string | undefined;
  let runIdMatches = false;
  let expired = false;
  let maxRequests = 0;

  if (!options.approval) {
    gateApproved = false;
    gateRefusal = "paid requests are not approved";
    problems.push("Run approval is absent by default (paid requests require explicit owner authorization via PaidRequestApproval)");
  } else {
    maxRequests = options.approval.maxRequests;
    runIdMatches = env[PAID_RUN_APPROVAL_ENV] === options.approval.runId && options.approval.runId === runId;
    const expMs = Date.parse(options.approval.expiresAt);
    expired = Number.isFinite(expMs) ? now().getTime() >= expMs : true;

    const gate = PaidRequestGate.fromApproval(options.approval, { env, now });
    gateRefusal = gate.refusal();
    gateApproved = gateRefusal === undefined;
    if (gateRefusal) {
      problems.push(`Approval gate refusal: ${gateRefusal}`);
    }
  }

  // 3. Budget and persistence checks
  const spendAllowance = options.spendAllowanceUsd;
  const maxRequestsRun = options.maxRequestsPerRun;
  const isSpendValid =
    typeof spendAllowance === "number" &&
    Number.isFinite(spendAllowance) &&
    spendAllowance > 0 &&
    spendAllowance <= 10_000;
  const isMaxRequestsValid =
    typeof maxRequestsRun === "number" &&
    Number.isSafeInteger(maxRequestsRun) &&
    maxRequestsRun > 0 &&
    maxRequestsRun <= 10_000;

  if (!isSpendValid || !isMaxRequestsValid) {
    problems.push(
      "Budget ceiling missing or invalid: spendAllowanceUsd must be a finite positive number <= 10,000 and maxRequestsPerRun must be a positive integer <= 10,000",
    );
  }

  if (options.approval && isMaxRequestsValid) {
    if (maxRequestsRun > options.approval.maxRequests) {
      problems.push(
        `maxRequestsPerRun (${maxRequestsRun}) exceeds approved request ceiling (${options.approval.maxRequests})`,
      );
    }
  }

  const budgetPresent = isSpendValid && isMaxRequestsValid;

  const persistentStoreConfigured = options.sessionStore !== undefined;
  if (!persistentStoreConfigured) {
    problems.push("Session store missing: a persistent CitizenSessionStore must be configured for budget continuity");
  }

  // 4. Emergency Revocation Drill
  let revocationFunctional = false;
  try {
    const drillApproval: PaidRequestApproval = options.approval ?? {
      ownerApprovalReference: "PREFLIGHT-DRILL-AUTH",
      runId,
      maxRequests: 10,
      expiresAt: new Date(now().getTime() + 60_000).toISOString(),
    };
    const drillGate = PaidRequestGate.fromApproval(drillApproval, {
      env: { [PAID_RUN_APPROVAL_ENV]: drillApproval.runId },
      now,
    });
    drillGate.revoke("preflight verification drill");
    revocationFunctional =
      drillGate.refusal()?.includes("paid request approval was revoked") === true &&
      drillGate.signal.aborted;
  } catch {
    revocationFunctional = false;
  }

  if (!revocationFunctional) {
    problems.push("Emergency revocation drill failed: gate.revoke() did not cleanly abort and refuse requests");
  }

  if (isFakeLive) {
    problems.push("--fake-live uses synthetic fixtures only; it cannot authorize real paid network dispatch");
  }

  const verdict: "READY" | "BLOCKED" | "NOT_APPROVED" | "NOT_READY" =
    isFakeLive
      ? "NOT_READY"
      : problems.length === 0
        ? "READY"
        : !options.approval
          ? "NOT_APPROVED"
          : "BLOCKED";

  const ready = !isFakeLive && problems.length === 0 && gateApproved;

  return {
    ...resolveSourceProvenance(),
    ready,
    verdict,
    environment: "offline_simulated",
    ...(isFakeLive ? { syntheticFixtures: true, mode: "offline-simulated", dryRun: true } : {}),
    disclaimer:
      "This report assesses offline provider configuration readiness. Offline simulated readiness does NOT demonstrate or claim a completed live Paper Minecraft trial.",
    citizens,
    gate: {
      approved: gateApproved,
      approvalPresent: Boolean(options.approval),
      runIdMatches,
      expired,
      maxRequests,
      refusalReason: gateRefusal,
    },
    budgets: {
      budgetPresent,
      persistentStoreConfigured,
      spendAllowanceUsd: options.spendAllowanceUsd,
      maxRequestsPerRun: options.maxRequestsPerRun,
      maxConcurrency: options.maxConcurrency,
    },
    revocation: {
      revocationFunctional,
    },
    problems,
  };
}

export function formatProviderPreflightReport(report: ProviderPreflightReport): string {
  const lines: string[] = [
    "==================================================================",
    " Provider Readiness Offline Preflight Assessment",
    ` Verdict:     ${report.verdict} (${report.ready ? "READY FOR TRIAL" : "NOT READY"})`,
    ` Environment: ${report.environment} (Offline verification)`,
    ` Source:      ${report.sourceSha} (${report.provenance})`,
    "==================================================================",
    "",
    `> Notice: ${report.disclaimer}`,
    "",
    "--- Citizen & Transport Configuration ---",
  ];

  for (const c of report.citizens) {
    lines.push(
      ` [${c.credentialFormatValid && c.hasConfiguredPrice ? "PASS" : "FAIL"}] ${c.citizenId} (${c.citizenName}): ` +
        `Family=${c.family}, Model=${c.model}, Env=${c.credentialEnv}, ` +
        `CredPresent=${c.credentialPresent}, FormatValid=${c.credentialFormatValid}, Priced=${c.hasConfiguredPrice}`,
    );
  }

  lines.push(
    "",
    "--- Owner Approval & Gate ---",
    ` Approval Present: ${report.gate.approvalPresent}`,
    ` Run ID Match:     ${report.gate.runIdMatches}`,
    ` Expired:          ${report.gate.expired}`,
    ` Request Ceiling:  ${report.gate.maxRequests}`,
    ` Gate Refusal:     ${report.gate.refusalReason ?? "none (approved)"}`,
    "",
    "--- Budget & Session Persistence ---",
    ` Ceilings Present: ${report.budgets.budgetPresent} (Spend=$${report.budgets.spendAllowanceUsd ?? "none"}, MaxReqs=${report.budgets.maxRequestsPerRun ?? "none"})`,
    ` Persistent Store: ${report.budgets.persistentStoreConfigured}`,
    "",
    "--- Emergency Stop Revocation Drill ---",
    ` Revocation Functional: ${report.revocation.revocationFunctional}`,
  );

  if (report.problems.length > 0) {
    lines.push("", "--- Detected Configuration Issues ---");
    for (const p of report.problems) {
      lines.push(` - ${p}`);
    }
  }

  lines.push("", "==================================================================");
  return lines.join("\n");
}
