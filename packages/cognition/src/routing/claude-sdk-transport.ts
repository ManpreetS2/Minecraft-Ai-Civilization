import Anthropic, { APIError } from "@anthropic-ai/sdk";
import { parseRetryAfterMs } from "../openai-responses.js";
import type { CitizenAssignment } from "./citizen-registry.js";
import type {
  ClaudeMessagesRequest,
  ClaudeMessagesResponse,
  ClaudeMessagesTransport,
} from "./claude-messages.js";
import { ClaudeTransportError } from "./claude-messages.js";
import { isClaudeApiKeyFormat, type PaidRequestGate } from "./paid-request-gate.js";

/**
 * The only code that can send a Claude request over a network, using the official metered API key. It lives behind its
 * own import path (`@civ/cognition/routing/claude-live`) so that nothing reaches it by importing the routing package.
 *
 * The transport by itself refuses to send unless the key looks like a Claude Console API key, its PaidRequestGate
 * approves the attempt, ANTHROPIC_CUSTOM_HEADERS is unset and the request is for the Messages endpoint. Used directly
 * it has no spend or token budget, does not know which run it serves, and its gate's count lasts only as long as the
 * process. Those come from CitizenProviderRegistry (`allowPaidRequests`, the cloud budget, the run ID match and, given
 * a session store, a saved count), so send citizens' requests through the registry.
 *
 * It has never reached the real API. Tests drive the real SDK against simulated HTTP responses. Request and response
 * shapes were checked against platform.claude.com on 2026-12-22, model IDs and prices on 2026-12-26. A key that is not
 * scoped to one workspace also needs an `anthropic-workspace-id` header, which is not sent: use a workspace-scoped key.
 */
const CLAUDE_API_ORIGIN = "https://api.anthropic.com";
const CLAUDE_MESSAGES_PATH = "/v1/messages";

export type ClaudeSdkTransportOptions = {
  apiKey: string;
  gate: PaidRequestGate;
  timeoutMs: number;
  /** Replaced by tests. Production uses the platform fetch. */
  fetchImpl?: typeof fetch;
};

export type AttemptState = {
  sent: boolean;
  status?: number;
  refusal?: string;
};

export function createClaudeSdkTransport(
  options: ClaudeSdkTransportOptions,
): ClaudeMessagesTransport {
  if (!isClaudeApiKeyFormat(options.apiKey)) {
    // Never include the value. This may be a subscription token someone pasted by mistake.
    throw new Error(
      "Claude citizens need a Claude Console API key; subscription and OAuth credentials are not accepted",
    );
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be finite and positive");
  }
  return {
    paid: true,
    gate: options.gate,
    async create(
      request: ClaudeMessagesRequest,
      { signal }: { signal: AbortSignal },
    ): Promise<ClaudeMessagesResponse> {
      // take() records the denial. It cannot claim an attempt here, because refusal() just said it would refuse.
      const preflight =
        environmentRefusal() ?? (options.gate.refusal() ? options.gate.take() : undefined);
      if (preflight) {
        throw new ClaudeTransportError({
          outcome: "not_sent",
          safeMessage: `Claude request not sent: ${preflight}`,
        });
      }

      const attempt: AttemptState = { sent: false };
      const client = buildClient(options, attempt);
      // "global" is standard pricing. Without it a workspace default could pick US-only inference at 1.1 times.
      const body = { ...request, inference_geo: "global" };
      let message: unknown;
      try {
        message = await client.messages.create(
          body as unknown as Anthropic.MessageCreateParamsNonStreaming,
          { signal, maxRetries: 0, timeout: options.timeoutMs },
        );
      } catch (error) {
        throw mapError(error, attempt);
      }
      // With a non-JSON content type the SDK returns the body as text instead of throwing.
      if (typeof message !== "object" || message === null) throw unreadableSuccess(attempt.status);
      return message as ClaudeMessagesResponse;
    },
  };
}

/** Every setting the SDK would otherwise take from the environment is fixed here, on every request. */
function buildClient(options: ClaudeSdkTransportOptions, attempt: AttemptState): Anthropic {
  return new Anthropic({
    apiKey: options.apiKey,
    baseURL: CLAUDE_API_ORIGIN,
    // The provider owns retries, so it can charge and persist each attempt.
    maxRetries: 0,
    timeout: options.timeoutMs,
    fetch: guardedFetch(options, attempt),
    fetchOptions: { redirect: "error" },
    // These keep private prompts out of logs and trace exporters.
    logLevel: "off",
    logger: SILENT_LOGGER,
    openTelemetry: false,
  });
}

const noop = () => undefined;
const SILENT_LOGGER = { error: noop, warn: noop, info: noop, debug: noop };

/** ANTHROPIC_CUSTOM_HEADERS adds headers to every request and cannot be turned off through a client option. */
function environmentRefusal(): string | undefined {
  return process.env.ANTHROPIC_CUSTOM_HEADERS ? "ANTHROPIC_CUSTOM_HEADERS is set" : undefined;
}

/** The final checkpoint: anything the SDK sends passes through here, so each attempt is verified and counted. */
export function guardedFetch(
  options: ClaudeSdkTransportOptions,
  attempt: AttemptState,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const refusal =
      url.origin !== CLAUDE_API_ORIGIN || url.pathname !== CLAUDE_MESSAGES_PATH
        ? "the request was not for the Claude Messages endpoint"
        : headers.get("authorization") !== `Bearer ${options.apiKey}` || headers.has("x-api-key")
          ? "the request was not authenticated with the configured API key alone"
          : options.gate.take();
    if (refusal) {
      attempt.refusal = refusal;
      throw new Error(refusal);
    }
    attempt.sent = true;
    const response = await (options.fetchImpl ?? globalThis.fetch)(input, {
      ...init,
      redirect: "error",
    });
    attempt.status = response.status;
    return response;
  };
}

/** Same classification as the OpenAI adapter. Only vetted tokens are kept: a body or SDK message can echo a prompt. */
function mapError(error: unknown, attempt: AttemptState): ClaudeTransportError {
  if (!attempt.sent) {
    return new ClaudeTransportError({
      outcome: "not_sent",
      safeMessage: `Claude request not sent${attempt.refusal ? `: ${attempt.refusal}` : ""}`,
    });
  }
  // A success status followed by any failure means a billable response whose usage could not be read.
  if (attempt.status !== undefined && attempt.status >= 200 && attempt.status < 300) {
    return unreadableSuccess(attempt.status);
  }
  if (error instanceof APIError && error.status !== undefined) {
    const detail = (
      error.error as
        | {
            error?: {
              type?: unknown;
              message?: unknown;
              details?: { error_code?: unknown } | null;
            };
          }
        | undefined
    )?.error;
    const code =
      safeToken(detail?.details?.error_code) ??
      (error.status === 400 ? causeOf400(detail?.message) : undefined) ??
      safeToken(detail?.type);
    return new ClaudeTransportError({
      outcome: "http_error",
      status: error.status,
      requestId: safeToken(error.requestID),
      retryAfterMs: parseRetryAfterMs(error.headers),
      safeMessage: `Claude HTTP ${error.status}${code ? ` (${code})` : ""}`,
    });
  }
  return new ClaudeTransportError({
    outcome: "no_response",
    safeMessage: "Claude request failed with no response",
  });
}

/**
 * No credit, a key without a workspace and a spend limit the owner set in the Console share one status and type, and
 * only their documented message (read 2026-12-26) tells them apart. The name returned is ours; the message itself is never passed on.
 */
function causeOf400(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  if (message.includes("credit balance is too low")) return "credit_balance_too_low";
  if (message.includes("not scoped to a workspace")) return "key_has_no_workspace";
  if (/You have reached your specified (workspace )?API usage limits/.test(message))
    return "own_spend_limit_reached";
  return undefined;
}

function unreadableSuccess(status: number | undefined): ClaudeTransportError {
  return new ClaudeTransportError({
    outcome: "unreadable_success",
    status,
    safeMessage: `Claude HTTP ${status ?? "success"} response could not be read`,
  });
}

function safeToken(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

/**
 * Builds the registry's `claudeTransportFor`. Passing it to a registry is not enough to spend: the registry also needs
 * `allowPaidRequests`, the approval must name its run, and the gate must approve each attempt.
 */
export function liveClaudeTransportFactory(gate: PaidRequestGate, fetchImpl?: typeof fetch) {
  return (assignment: CitizenAssignment, apiKey: string): ClaudeMessagesTransport =>
    createClaudeSdkTransport({ apiKey, gate, timeoutMs: assignment.timeoutMs, fetchImpl });
}
