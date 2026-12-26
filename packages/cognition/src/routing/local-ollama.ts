import { Agent, request as httpRequest } from "node:http";
import { redactError, sanitizePromptText } from "@civ/shared";
import { z } from "zod";
import {
  CloudDecisionLedger,
  type CloudDecisionRecord,
  type PromptObserver,
  type ReplyRepair,
} from "../decision-record.js";
import { decisionSchemaFor } from "../goals.js";
import { formatPrompt } from "../ollama.js";
import { DECISION_SYSTEM_PROMPT, isLoopbackHostname } from "../openai-responses.js";
import {
  extractJson,
  validateDecisionForLogging,
  type CognitionPrompt,
  type CognitionProvider,
  type HighLevelDecision,
} from "../schema.js";
import { emptyCitizenAccount } from "./citizen-budget.js";
import { CLAUDE_DECISION_SCHEMA } from "./claude-messages.js";
import {
  CitizenCognitionSession,
  CitizenRoutingError,
  type CitizenSessionStore,
} from "./citizen-registry.js";

/**
 * One citizen on a model that Ollama runs on this PC. It shares no code path with the paid providers: there is no key,
 * no price and no fallback here, and the only address it can connect to is this machine's own.
 *
 * Ollama itself can pass a request on to its cloud, for a model with a cloud name or a local name that points at a
 * hosted model. From version 0.18, a name ending in ":local" makes Ollama refuse both. Every request uses it, so a model
 * replaced during a run is refused too. An older Ollama does not know the ending and refuses the name.
 * The run asks for 0.32 or newer, because before 0.31.2 Ollama drops the reply format for Qwen 3.5 with thinking off.
 */
export type LocalCitizenAssignment = {
  citizenId: string;
  citizenName: string;
  family: "ollama";
  model: string;
  host: string;
  timeoutMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
};

/** Why this name cannot be used, or undefined. */
export function localModelProblem(model: string): string | undefined {
  if (/[:-]cloud$/i.test(model)) return `'${model}' is a model hosted by Ollama, not a local one`;
  if (!/^[\w./-]+(:[\w.-]+)?$/.test(model) || /:local$/i.test(model))
    return `'${model}' is not a plain Ollama model name such as qwen3.5:9b`;
  return undefined;
}

function localAddress(host: string): { host: string; port: number } | undefined {
  // The whole address is spelled out, so a login, a path or another scheme cannot hide in it.
  if (!/^http:\/\/[^/?#@\\\s]+\/?$/.test(host) || !URL.canParse(host)) return undefined;
  const { hostname, port } = new URL(host);
  if (!isLoopbackHostname(hostname)) return undefined;
  // A literal address: "localhost" can be pointed elsewhere by the hosts file.
  return { host: hostname === "[::1]" ? "::1" : "127.0.0.1", port: Number(port || 80) };
}

export const localCitizenSchema = z
  .object({
    citizenId: z.string().min(1).max(64),
    citizenName: z.string().min(1).max(64),
    family: z.literal("ollama"),
    model: z.string().superRefine((model, ctx) => {
      const problem = localModelProblem(model);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
    host: z.string().refine((host) => localAddress(host) !== undefined, {
      message: "must be this PC, for example http://127.0.0.1:11434",
    }),
    timeoutMs: z.number().int().positive(),
    maxInputTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
  })
  .strict();

const MAX_REPLY_BYTES = 1_000_000;

type Reply = { status: number; body: Record<string, unknown> };

/**
 * node:http with its own agent, not fetch: it follows no redirect, and a proxy set for Node in the environment does not
 * apply. Aborting closes the connection, which makes Ollama stop generating.
 */
function ask(
  assignment: LocalCitizenAssignment,
  path: "/api/chat" | "/api/show" | "/api/version",
  /** Without one, this is a GET. */
  body: object | undefined,
  signal: AbortSignal,
  /** Called when the connection opens. Until then, nothing has left this program. */
  onConnected?: () => void,
): Promise<Reply> {
  const address = localAddress(assignment.host);
  if (!address) return Promise.reject(new Error("the Ollama address is not on this PC"));
  return new Promise((resolve, reject) => {
    // The request reports what goes wrong before the reply starts, the response what goes wrong after.
    const failed = (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "ECONNREFUSED"
          ? new Error(`Ollama is not running at ${assignment.host}`)
          : error.code === "ECONNRESET" && !signal.aborted
            ? new Error("Ollama closed the connection before it answered; it may have stopped")
            : error,
      );
    const request = httpRequest(
      {
        ...address,
        path,
        method: body ? "POST" : "GET",
        agent: new Agent(),
        signal,
        headers: { "content-type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) request.destroy(new Error("Ollama's reply was too large"));
          else chunks.push(chunk);
        });
        response.on("error", failed);
        response.on("end", () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            parsed = undefined;
          }
          if (parsed === null || typeof parsed !== "object")
            return reject(new Error(`Ollama HTTP ${response.statusCode}: the reply was not JSON`));
          resolve({ status: response.statusCode ?? 0, body: parsed as Record<string, unknown> });
        });
      },
    );
    request.on("socket", (socket) => socket.on("connect", () => onConnected?.()));
    request.on("error", failed);
    request.end(body && JSON.stringify(body));
  });
}

function assertLocalReply({ status, body }: Reply, model: string, checking = false): void {
  if (body.remote_host || body.remote_model)
    throw new HostedModelError(`Ollama says '${model}' runs on another computer`);
  if (status === 200) return;
  if (status === 404)
    throw new Error(`Ollama has no local model '${model}' (missing, or hosted by Ollama)`);
  const why = typeof body.error === "string" ? sanitizePromptText(body.error).slice(0, 200) : "";
  throw new Error(
    `Ollama HTTP ${status}${why ? `: ${why}` : ""}` +
      (status === 400 && checking ? " (this needs Ollama 0.32 or newer)" : ""),
  );
}

class HostedModelError extends Error {}

/** Tokens the chat template adds around the two messages. */
const FRAMING_TOKENS = 512;

/** What Ollama is asked to make room for: the largest prompt allowed, plus the reply. */
export function localContextTokens(
  assignment: Pick<LocalCitizenAssignment, "maxInputTokens" | "maxOutputTokens">,
): number {
  return assignment.maxInputTokens + assignment.maxOutputTokens;
}

/** The same for every request of a run: other room would make Ollama load the model again. */
function modelOptions(assignment: LocalCitizenAssignment) {
  return {
    temperature: 0.2,
    num_ctx: localContextTokens(assignment),
    num_predict: assignment.maxOutputTokens,
  };
}

/** For the requests before a run: `late` is the message when there is no answer in time. */
async function askWithin(
  milliseconds: number,
  late: string,
  ...[assignment, path, body]: [LocalCitizenAssignment, Parameters<typeof ask>[1], object?]
): Promise<Reply> {
  const signal = AbortSignal.timeout(milliseconds);
  return ask(assignment, path, body, signal).catch((error: unknown) => {
    if (signal.aborted) throw new Error(late);
    throw error;
  });
}

/** Before anything connects: Ollama answers, is new enough, has the model on this PC, and the model can hold the whole prompt. */
export async function checkLocalModel(assignment: LocalCitizenAssignment): Promise<void> {
  const { model } = assignment;
  const late = `Ollama at ${assignment.host} did not answer within 10 seconds`;
  const { version } = (await askWithin(10_000, late, assignment, "/api/version")).body;
  const [, major, minor] = /^(\d+)\.(\d+)(?!\d)/.exec(String(version)) ?? [];
  if (major === undefined)
    throw new Error(`the program at ${assignment.host} does not say which version of Ollama it is`);
  // 0.0.0 is an Ollama somebody built from its source.
  if (Number(major) === 0 && Number(minor) < 32 && version !== "0.0.0")
    throw new Error(
      `Ollama ${sanitizePromptText(String(version)).slice(0, 40)} is too old; update it to 0.32 or newer`,
    );
  const reply = await askWithin(10_000, late, assignment, "/api/show", { model: `${model}:local` });
  assertLocalReply(reply, model, true);
  const info = Object.entries((reply.body.model_info ?? {}) as Record<string, unknown>);
  const most = info.find(([key]) => key.endsWith(".context_length"))?.[1];
  const needed = localContextTokens(assignment);
  // Ollama lowers a larger context to the model's own limit and only writes that in its log.
  if (typeof most !== "number")
    throw new Error(`Ollama does not say how much text '${model}' can hold`);
  if (most < needed)
    throw new Error(`'${model}' holds ${most} tokens, but this run asks ${needed}`);
}

/**
 * Before anything connects: Ollama loads the model into memory and writes nothing. When a request is dropped while the
 * model still loads, Ollama gives up loading it, so a model that needs longer than one decision may take would never
 * be ready.
 */
export async function loadLocalModel(assignment: LocalCitizenAssignment): Promise<void> {
  const { model } = assignment;
  const reply = await askWithin(
    300_000,
    `Ollama did not load '${model}' within 5 minutes`,
    assignment,
    "/api/chat",
    { model: `${model}:local`, messages: [], stream: false, options: modelOptions(assignment) },
  );
  assertLocalReply(reply, model);
}

class LocalOllamaProvider implements CognitionProvider {
  readonly name = "ollama-local";
  private readonly inflight = new Set<AbortController>();
  private closedFor: string | undefined;

  constructor(
    private readonly assignment: LocalCitizenAssignment,
    /** Counts the request, or says why there may not be another. */
    private readonly takeRequest: () => string | undefined,
    /** Takes one back that was dropped before it left. */
    private readonly returnRequest: () => void,
    private readonly used: (inputTokens: number, outputTokens: number) => void,
    private readonly ledger: CloudDecisionLedger,
  ) {}

  get recentDecisions(): CloudDecisionRecord[] {
    return this.ledger.recent();
  }

  permitsLocalFallback(): boolean {
    return false;
  }

  cancelInFlight(): void {
    for (const controller of this.inflight) controller.abort();
  }

  close(): void {
    this.closedFor ??= "the local model session is shut down";
    this.cancelInFlight();
  }

  /** One attempt. There is no retry: the next decision is a minute away, and a retry would add work to a slow model. */
  async decide(
    prompt: CognitionPrompt,
    timeoutMs = this.assignment.timeoutMs,
  ): Promise<HighLevelDecision> {
    const { model, maxInputTokens } = this.assignment;
    const id = crypto.randomUUID();
    const startedMs = Date.now();
    const record: CloudDecisionRecord = {
      id,
      citizenName: prompt.citizenName,
      provider: this.name,
      model,
      trigger: "routine_deliberation",
      startedAt: new Date(startedMs).toISOString(),
      estimatedCostUsd: 0,
      ok: false,
      notSent: true,
    };
    const controller = new AbortController();
    let timedOut = false;
    let connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.closedFor) throw new Error(this.closedFor);
      const schema = decisionSchemaFor(CLAUDE_DECISION_SCHEMA, prompt);
      // The paid APIs show the model the schema, with the choices and what they do. Ollama only holds the reply to it.
      const system = `${DECISION_SYSTEM_PROMPT} The reply must match this JSON schema: ${JSON.stringify(schema)}`;
      const user = formatPrompt(prompt);
      // A token is at least one byte, so a prompt within this limit always fits the context asked for below.
      const bound = Buffer.byteLength(system) + Buffer.byteLength(user) + FRAMING_TOKENS;
      if (bound > maxInputTokens)
        throw new Error(`request input bound ${bound} exceeds the input limit ${maxInputTokens}`);
      const refusal = this.takeRequest();
      if (refusal) throw new Error(refusal);

      this.ledger.sending({ id, citizenName: prompt.citizenName, system, user });
      record.notSent = undefined;
      this.inflight.add(controller);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const reply = await ask(
        this.assignment,
        "/api/chat",
        {
          model: `${model}:local`,
          stream: false,
          think: false,
          format: schema,
          // Ollama answers with an error instead of cutting the prompt or dropping its start while it writes.
          truncate: false,
          shift: false,
          options: modelOptions(this.assignment),
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        },
        controller.signal,
        () => (connected = true),
      );
      record.httpStatus = reply.status;
      assertLocalReply(reply, model);
      record.inputTokens = count(reply.body.prompt_eval_count);
      record.outputTokens = count(reply.body.eval_count);
      this.used(record.inputTokens ?? 0, record.outputTokens ?? 0);
      if (reply.body.done_reason === "length")
        throw new Error("the model's reply was cut off at maxOutputTokens");
      const content = (reply.body.message as { content?: unknown } | undefined)?.content;
      const { value, repairs } = repairReply(
        extractJson(typeof content === "string" ? content : ""),
      );
      const decision = validateDecisionForLogging(value);
      record.ok = true;
      if (repairs.length > 0) record.repairs = repairs;
      record.acceptedGoal = decision.goal;
      return decision;
    } catch (thrown) {
      if (thrown instanceof HostedModelError) this.closedFor = thrown.message;
      const error = timedOut
        ? new Error(`the local model gave no answer within ${timeoutMs / 1000} seconds`)
        : controller.signal.aborted
          ? new Error("the local model request was cancelled")
          : redactError(thrown);
      // A run can stop in the moment between making a request and opening its connection.
      if (controller.signal.aborted && !connected) {
        record.notSent = true;
        this.returnRequest();
        this.ledger.notSent({ id, citizenName: prompt.citizenName });
      }
      record.failureReason = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(controller);
      record.completedAt = new Date().toISOString();
      record.latencyMs = Date.now() - startedMs;
      this.ledger.push(record);
    }
  }
}

/**
 * Ollama's reply format cannot hold a number to a range or a text to a length. Neither field changes what the citizen
 * does: priority is not used at all, and the reason is only shown. So a slip in one of them does not cost the choice.
 * The goal, its target and its parameters are never touched here.
 */
function repairReply(reply: unknown): { value: unknown; repairs: ReplyRepair[] } {
  const repairs: ReplyRepair[] = [];
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return { value: reply, repairs };
  const value = { ...reply } as Record<string, unknown>;
  const { priority, reason } = value;
  if (typeof priority === "number" && Number.isFinite(priority) && (priority < 0 || priority > 1)) {
    value.priority = priority < 0 ? 0 : 1;
    repairs.push("priority");
  }
  if (typeof reason === "string" && !reason.trim()) {
    value.reason = "(the model gave no reason)";
    repairs.push("reason");
  }
  return { value, repairs };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Takes the place of CitizenProviderRegistry in a local solo run. It cannot hold a paid citizen. */
export class LocalModelRouter {
  private readonly session: CitizenCognitionSession<LocalCitizenAssignment>;
  private readonly account = emptyCitizenAccount();
  private readonly modelCallListeners = new Set<(record: CloudDecisionRecord) => void>();
  private readonly promptObservers = new Set<PromptObserver>();

  constructor(
    private readonly options: {
      runId: string;
      assignment: LocalCitizenAssignment;
      maxRequests: number;
      store: CitizenSessionStore;
      now?: () => Date;
    },
  ) {
    const { runId, store, maxRequests } = options;
    // Checked again here, so that no caller can skip the rules of the demo file.
    const assignment = localCitizenSchema.parse(options.assignment);
    const { citizenId, citizenName, family, model } = assignment;
    const prior = store.load(citizenId);
    if (prior && (prior.family !== family || prior.model !== model))
      throw new Error(
        `citizen ${citizenId} was ${prior.family}/${prior.model}; refusing to continue as ${family}/${model}`,
      );
    const resumed = prior?.runId === runId ? prior : undefined;
    // A restart keeps the count of requests.
    if (resumed) Object.assign(this.account, resumed.account);
    const sessionId = resumed?.sessionId ?? `${runId}:${citizenId}:${crypto.randomUUID()}`;
    let decisions = resumed?.decisions ?? 0;
    const save = () =>
      store.save({
        schemaVersion: 1,
        runId,
        citizenId,
        citizenName,
        family,
        model,
        sessionId,
        decisions,
        account: this.account,
      });
    const provider = new LocalOllamaProvider(
      assignment,
      () => {
        if (this.account.requests >= maxRequests) {
          this.account.refused += 1;
          return "request budget exhausted";
        }
        this.account.requests += 1;
        save();
        return undefined;
      },
      () => {
        this.account.requests -= 1;
        save();
      },
      (inputTokens, outputTokens) => {
        this.account.inputTokens += inputTokens;
        this.account.outputTokens += outputTokens;
        save();
      },
      new CloudDecisionLedger(
        200,
        (entry) => {
          for (const listener of this.modelCallListeners) listener({ ...entry, citizenId });
        },
        {
          sending: (prompt) => {
            for (const observer of this.promptObservers) observer.sending({ ...prompt, citizenId });
          },
          notSent: (prompt) => {
            for (const observer of this.promptObservers) observer.notSent({ ...prompt, citizenId });
          },
        },
      ),
    );
    this.session = new CitizenCognitionSession(assignment, sessionId, provider, undefined, {
      correlationId: () => crypto.randomUUID(),
      now: options.now ?? (() => new Date()),
      decided: () => {
        decisions += 1;
        save();
      },
      evidence: () => undefined,
    });
    save();
  }

  providerFor(citizenId: string): CitizenCognitionSession<LocalCitizenAssignment> {
    if (citizenId !== this.session.citizenId)
      throw new CitizenRoutingError(
        "UNASSIGNED",
        `citizen ${citizenId} has no provider assignment`,
      );
    return this.session;
  }

  onModelCall(listener: (record: CloudDecisionRecord) => void): () => void {
    this.modelCallListeners.add(listener);
    return () => this.modelCallListeners.delete(listener);
  }

  onPrompt(observer: PromptObserver): () => void {
    this.promptObservers.add(observer);
    return () => this.promptObservers.delete(observer);
  }

  describe(citizenId: string): { provider: string; model: string; authentication: string } {
    const { family, model } = this.providerFor(citizenId).assignment;
    return { provider: family, model, authentication: "none (local, free)" };
  }

  accounting() {
    return {
      experiment: {
        requestsUsed: this.account.requests,
        maxRequestsPerRun: this.options.maxRequests,
        spendUsd: 0,
      },
      citizens: { [this.session.citizenId]: { ...this.account } },
    };
  }

  closeAll(): void {
    this.session.close();
  }
}
