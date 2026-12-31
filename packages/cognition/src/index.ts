import {
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  PaidRequestRefusedError,
} from "./routing/paid-request-gate.js";
import type { AppConfig } from "@civ/shared";
import { resolveCognitionConfig } from "./config.js";
import { CloudBudgetGate } from "./cloud-budget.js";
import { CloudDecisionLedger, type PromptObserver } from "./decision-record.js";
import { HeuristicProvider } from "./heuristic.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAiResponsesProvider, isLoopbackHostname } from "./openai-responses.js";
import { LocalFallbackCognitionProvider } from "./cloud-fallback.js";
import type { Goal as CognitionGoal } from "./goals.js";
import { normalizeGoal as normalizeCognitionGoal } from "./normalize.js";
import type { CognitionProvider } from "./schema.js";

export type CreateCognitionOptions = {
  /** Injected fetch for offline tests — never hits a paid network when provided as a mock. */
  fetchImpl?: typeof fetch;
  ledger?: CloudDecisionLedger;
  /** Sees the words sent to the Ollama fallback, which has no ledger of its own. */
  prompts?: PromptObserver;
  budget?: CloudBudgetGate;
  /** The owner's approval for this run. Without it no cloud request is sent. */
  paidGate?: PaidRequestGate;
};

export { PAID_RUN_APPROVAL_ENV, PaidRequestGate };

export function createCognition(
  config: AppConfig,
  options: CreateCognitionOptions = {},
): CognitionProvider {
  const cog = resolveCognitionConfig(config);
  if (!cog.enabled) {
    return new HeuristicProvider();
  }
  if (cog.provider === "openai") {
    if (!cog.cloud.enabled) {
      return new HeuristicProvider();
    }
    const budget =
      options.budget ??
      new CloudBudgetGate({
        maxConcurrency: cog.cloud.maxConcurrency,
        maxRequestsPerRun: cog.cloud.maxRequestsPerRun,
        spendAllowanceUsd: cog.cloud.spendAllowanceUsd,
      });
    const provider = new OpenAiResponsesProvider({
      apiKey: cog.cloud.apiKey,
      model: cog.cloud.model,
      baseUrl: cog.cloud.baseUrl,
      customEndpointHost: cog.cloud.customEndpointHost,
      timeoutMs: cog.cloud.timeoutMs,
      maxInputTokens: cog.cloud.maxInputTokens,
      maxOutputTokens: cog.cloud.maxOutputTokens,
      maxRetries: cog.cloud.maxRetries,
      budget,
      ledger: options.ledger,
      // Nothing paid leaves without the run's approval, asked before every attempt. A supplied fetch is a test's.
      fetchImpl:
        options.paidGate || !options.fetchImpl
          ? gatedFetch(options.paidGate ?? PaidRequestGate.denyAll(), options.fetchImpl)
          : options.fetchImpl,
    });
    if (cog.cloud.fallbackProvider === "heuristic") {
      return new LocalFallbackCognitionProvider(provider, new HeuristicProvider());
    }
    if (cog.cloud.fallbackProvider === "ollama") {
      return new LocalFallbackCognitionProvider(
        provider,
        createLoopbackOllama(cog.host, cog.routineModel, options.prompts),
      );
    }
    return provider;
  }
  if (cog.provider === "ollama") {
    return new OllamaProvider(cog.host, cog.routineModel, options.ledger);
  }
  return new HeuristicProvider();
}

function gatedFetch(gate: PaidRequestGate, fetchImpl?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const refusal = gate.take();
    if (refusal) throw new PaidRequestRefusedError(`OpenAI request not sent: ${refusal}`);
    return (fetchImpl ?? globalThis.fetch)(input, init);
  };
}

/** Ollama can proxy hosted models, so only a server on this machine counts as a non-paid fallback. */
function createLoopbackOllama(
  host: string,
  model: string,
  prompts?: PromptObserver,
): OllamaProvider {
  let hostname: string;
  try {
    hostname = new URL(host).hostname;
  } catch {
    throw new Error("OLLAMA_HOST must be a valid URL to use CLOUD_FALLBACK_PROVIDER=ollama");
  }
  if (!isLoopbackHostname(hostname)) {
    throw new Error("CLOUD_FALLBACK_PROVIDER=ollama requires a loopback OLLAMA_HOST");
  }
  return new OllamaProvider(host, model, new CloudDecisionLedger(200, undefined, prompts));
}

export { HeuristicProvider, isHeuristicDecision } from "./heuristic.js";
export { LocalFallbackCognitionProvider } from "./cloud-fallback.js";
export { OllamaProvider, formatPrompt } from "./ollama.js";
export {
  OpenAiResponsesProvider,
  assertOpenAiConfig,
  extractResponsesOutputText,
} from "./openai-responses.js";
export { CloudAdmissionError, CloudBudgetGate } from "./cloud-budget.js";
export {
  CloudDecisionLedger,
  type CloudDecisionRecord,
  type PromptObserver,
  type SentPrompt,
} from "./decision-record.js";
export {
  OPENAI_ALLOWED_MODELS,
  OPENAI_MODEL_PRICES,
  boundCloudAttemptCostUsd,
  estimateCloudCostUsd,
  hasCloudModelPrice,
  isAllowedOpenAiModel,
} from "./cloud-prices.js";
export {
  CognitionDecisionSchema,
  DecisionSchema,
  extractJson,
  normalizeDecisionInput,
  validateCognitionDecision,
  validateDecision,
  type CognitionDecision,
  type CognitionPrompt,
  type CognitionProvider,
  type CommunicationIntent,
  type HighLevelDecision,
} from "./schema.js";
export {
  GOALS as COGNITION_GOALS,
  GOAL_ALIASES,
  GOAL_SET,
  MODEL_GOALS,
  type Goal as CognitionGoal,
} from "./goals.js";

/**
 * Goals the executor can dispatch on this branch (goal dispatch is keyed by exactly these). The wider reference goal
 * list is exported as COGNITION_GOALS; goals outside this set normalize to undefined and dispatch as unsupported.
 */
export const GOALS = [
  "gather_food",
  "gather_wood",
  "mine_stone",
  "craft_tools",
  "build_shelter",
  "contribute_to_project",
  "help_citizen",
  "deposit",
  "withdraw",
  "rest",
  "explore",
  "defend",
  "eat",
  "sleep",
  "give_item",
  "farm",
  "attack_citizen",
  "leave_community",
  "join_community",
  "invite_citizen",
  "take_cover",
  "go_home",
  "build_community_shelter",
] as const satisfies readonly CognitionGoal[];

export type Goal = (typeof GOALS)[number];

const EXECUTOR_GOAL_SET = new Set<string>(GOALS);

export function normalizeGoal(raw: unknown): Goal | undefined {
  const goal = normalizeCognitionGoal(raw);
  return goal && EXECUTOR_GOAL_SET.has(goal) ? (goal as Goal) : undefined;
}
export {
  resolveCognitionConfig,
  type CognitionConfig,
  type CloudCognitionConfig,
} from "./config.js";
export {
  ModelRouter,
  isRareReflection,
  type CognitionMode,
  type DeliberationTrigger,
} from "./router.js";
export { detectEmergencyReflex, type ReflexDecision, type WorldView } from "./reflex.js";
export {
  CognitionContextBuilder,
  type ContextBuilderInput,
  type EngineAwareContext,
  type RelevantGameKnowledge,
} from "./context-builder.js";
export { trimCognitionContext, estimateTokens } from "./trim.js";
export { buildDeliberationMessages, promptContainsPersonalityInjection } from "./prompt.js";
export {
  CognitionService,
  assumptionsFrom,
  type DecideRequest,
  type DecideResult,
  type Deliberator,
} from "./service.js";
export { InferenceQueue } from "./queue.js";
export { isDecisionStale, type DecisionAssumptions } from "./stale.js";
export { shouldDeliberate, createCooldownState, markDeliberated } from "./cooldown.js";
export { validateReflectionProposal, type ReflectionProposal } from "./reflection-schema.js";
export { applyReflectionProposal } from "./reflection-apply.js";
export { heuristicDeliberation } from "./heuristic-deliberation.js";
export { DecisionLogBuffer, type DecisionLog } from "./observability.js";
export { classifyFailure, isSystemFailure, type FailureSignal } from "./classify.js";
export { ExperienceLedger, type AttemptInput } from "./experience-ledger.js";
export {
  validateLessonProposal,
  validateDecisionEvaluation,
  type LessonProposal,
} from "./lesson-schema.js";
export {
  adaptMinecraftKnowledge,
  decisionContradictsMechanics,
  type GameKnowledgeProvider,
} from "./game-knowledge.js";
export { renderLearningJournal, writeLearningJournal } from "./journal.js";
