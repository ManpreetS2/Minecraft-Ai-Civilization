import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { approvalJournal } from "./approval-journal.js";
import { CloudBudgetGate } from "../cloud-budget.js";
import { hasCloudModelPrice, isAllowedClaudeModel, isAllowedOpenAiModel } from "../cloud-prices.js";
import { HeuristicProvider } from "../heuristic.js";
import { OllamaProvider } from "../ollama.js";
import { isLoopbackHostname, OpenAiResponsesProvider, type FetchLike } from "../openai-responses.js";
import type { CognitionPrompt, CognitionProvider, HighLevelDecision } from "../schema.js";
import {
  CitizenBudgetView,
  emptyCitizenAccount,
  type CitizenAccount,
  type CitizenBudgetLimits,
} from "./citizen-budget.js";
import { ClaudeMessagesProvider, type ClaudeEffort, type ClaudeMessagesTransport } from "./claude-messages.js";
import { revocationBlocks, PaidRequestGate, type PaidRequestApproval, isOpenAiApiKeyFormat, isClaudeApiKeyFormat, type BudgetRevocationRecord, type PaidRequestGateSessionStore } from "./paid-request-gate.js";

/** Experiment metadata only. Authorization code must never read this. */
export type ProviderFamily = "gpt" | "claude";

export type CitizenFallback =
  | { kind: "none" }
  | { kind: "heuristic" }
  /** Ollama can proxy hosted models, so only a server on this machine counts as non-paid. */
  | { kind: "loopback-ollama"; host: string; model: string };

/** A reference to a secret, never the secret. Safe to log and persist. */
export type CredentialRef = { env: string };

/** Explicit for every citizen. Nothing is inherited from another citizen or a global default. */
export type CitizenAssignment = {
  citizenId: string;
  citizenName: string;
  family: ProviderFamily;
  model: string;
  credential: CredentialRef;
  timeoutMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxRetries: number;
  /** Claude only. The allowlisted GPT models take no reasoning setting. */
  effort?: ClaudeEffort;
  limits?: CitizenBudgetLimits;
  fallback?: CitizenFallback;
};

export type CitizenRoutingErrorCode =
  | "UNASSIGNED"
  | "MISROUTED"
  | "BUSY"
  | "SUSPENDED"
  | "CLOSED"
  | "STALE_RESPONSE";

export class CitizenRoutingError extends Error {
  constructor(
    readonly code: CitizenRoutingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CitizenRoutingError";
  }
}

export type DecisionEvidence = {
  seq: number;
  at: string;
  runId: string;
  citizenId: string;
  sessionId: string;
  family: ProviderFamily;
  model: string;
  correlationId: string;
  outcome: "decided" | "fallback" | "failed" | "cancelled" | "stale";
  decidedBy: string;
  goal?: string;
  failure?: string;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
  unverifiedHoldUsd?: number;
  latencyMs: number;
};

/** Persisted identity and accounting. It holds no prompts, replies, memories or credentials. */
export type CitizenSessionRecord = {
  schemaVersion: 1;
  runId: string;
  citizenId: string;
  citizenName: string;
  family: ProviderFamily;
  model: string;
  sessionId: string;
  decisions: number;
  account: CitizenAccount;
  /** Why cost policy closed this run, if it did. A normal shutdown is not recorded, so a restart can continue. */
  experimentClosedReason?: string;
};

export type BudgetEnvelopeRecord = {
  schemaVersion: 1;
  spendAllowanceUsd: number;
  maxRequests: number;
  spendUsd: number;
  heldUsd: number;
  requestsUsed: number;
  closedReason?: string;
  revocation?: BudgetRevocationRecord;
  activeApprovalReference?: string;
  approvalJournalRequired?: boolean;
  lastRunId: string;
  updatedAt: string;
};

export type CitizenSessionStore = PaidRequestGateSessionStore & {
  load(citizenId: string): CitizenSessionRecord | undefined;
  save(record: CitizenSessionRecord): void;
  loadEnvelope?(): BudgetEnvelopeRecord | undefined;
  saveEnvelope?(envelope: BudgetEnvelopeRecord): void;
};

export function createInMemoryCitizenSessionStore(): CitizenSessionStore {
  const records = new Map<string, string>();
  let envelope: BudgetEnvelopeRecord | undefined;
  return {
    durable: false,
    load: (citizenId) => {
      const raw = records.get(citizenId);
      return raw === undefined ? undefined : (JSON.parse(raw) as CitizenSessionRecord);
    },
    save: (record) => {
      records.set(record.citizenId, JSON.stringify(record));
    },
    loadEnvelope: () => (envelope ? { ...envelope } : undefined),
    saveEnvelope: (env) => {
      if (envelope?.revocation) {
        envelope = {
          ...env,
          revocation: envelope.revocation,
          closedReason: env.closedReason?.includes("revok") ? env.closedReason : envelope.closedReason,
        };
      } else {
        envelope = { ...env };
      }
    },
  };
}

/** One JSON file, replaced atomically, so a crash leaves the previous complete state. */
export function createJsonFileCitizenSessionStore(filePath: string): CitizenSessionStore {
  const read = (): { records: Record<string, CitizenSessionRecord>; envelope?: BudgetEnvelopeRecord } => {
    if (!existsSync(filePath)) return { records: {} };
    try {
      const raw = readFileSync(filePath, "utf8");
      if (!raw.trim()) {
        throw new Error(`Persisted session store at '${filePath}' is empty`);
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Malformed session store");
      const envelope = parsed.__envelope__ as BudgetEnvelopeRecord | undefined;
      const records = { ...parsed } as Record<string, CitizenSessionRecord>;
      delete (records as Record<string, unknown>).__envelope__;
      return { records, envelope };
    } catch (err) {
      throw new Error(`Failed to read persisted session store at '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const journal=approvalJournal(`${filePath}.approvals.json`, (approval) => {
    const all: Record<string,unknown> = existsSync(filePath) ? JSON.parse(readFileSync(filePath,"utf8")) : {
      __envelope__:{schemaVersion:1,spendAllowanceUsd:0,maxRequests:approval.maxRequests,
        spendUsd:0,heldUsd:0,requestsUsed:0,lastRunId:approval.runId,updatedAt:new Date().toISOString()}
    };
    if (!all.__envelope__ || typeof all.__envelope__ !== "object" || Array.isArray(all.__envelope__)) throw new Error("Missing accounting envelope");
    all.__envelope__={...all.__envelope__,approvalJournalRequired:true};
    const temp=`${filePath}.marker.tmp`;writeFileSync(temp,JSON.stringify(all),{mode:0o600});renameSync(temp,filePath);
  });
  return {
    durable: true,
    hasPriorRecords: () => Object.keys(read().records).length > 0 || journal.exists(),
    hasApprovalJournal: journal.exists,
    readApproval: journal.read,
    claimApproval: journal.claim,
    persistRevocation: journal.revoke,
    load: (citizenId) => read().records[citizenId],
    save: (record) => journal.transaction(() => {
      mkdirSync(dirname(filePath), { recursive: true });
      const current = read();
      const all: Record<string, unknown> = { ...current.records, [record.citizenId]: record };
      if (current.envelope) all.__envelope__ = current.envelope;
      const temp = `${filePath}.tmp`;
      writeFileSync(temp, JSON.stringify(all, null, 2));
      renameSync(temp, filePath);
    }),
    loadEnvelope: () => read().envelope,
    saveEnvelope: (envelope) => journal.transaction(() => {
      mkdirSync(dirname(filePath), { recursive: true });
      const current = read();
      const mergedEnvelope = { ...envelope, approvalJournalRequired: current.envelope?.approvalJournalRequired || journal.exists() || envelope.approvalJournalRequired };
      // CRITICAL S8 DEFENSE: Never allow an in-flight or subsequent save to overwrite an existing revocation on disk
      if (current.envelope?.revocation && (!envelope.revocation || envelope.revocation.runId !== envelope.lastRunId || envelope.revocation.ownerApprovalReference !== envelope.activeApprovalReference)) {
        mergedEnvelope.revocation = current.envelope.revocation;
        if (!mergedEnvelope.closedReason?.includes("revok") && current.envelope.lastRunId === envelope.lastRunId && (!envelope.activeApprovalReference || current.envelope.activeApprovalReference === envelope.activeApprovalReference)) {
          mergedEnvelope.closedReason = current.envelope.closedReason ?? `paid request approval was revoked: ${current.envelope.revocation.reason}`;
        }
      }
      const all: Record<string, unknown> = { ...current.records, __envelope__: mergedEnvelope };
      const temp = `${filePath}.tmp`;
      writeFileSync(temp, JSON.stringify(all, null, 2));
      renameSync(temp, filePath);
    }),
  };
}

export type CitizenRegistryOptions = {
  runId: string;
  assignments: readonly CitizenAssignment[];
  experiment: { maxConcurrency: number; maxRequestsPerRun: number; spendAllowanceUsd: number };
  resolveSecret: (ref: CredentialRef) => string | undefined;
  /** Required. Without an injected fetch, GPT citizens need allowPaidRequests. */
  fetchImpl?: FetchLike;
  /** Required for Claude citizens. No live transport ships in this repository yet. */
  claudeTransportFor?: (assignment: CitizenAssignment, apiKey: string) => ClaudeMessagesTransport;
  /** Must be set deliberately before anything can use the real network. Default false. */
  allowPaidRequests?: boolean;
  /** First wait between attempts when the provider gives no retry-after. Tests use 0. */
  retryBaseDelayMs?: number;
  store?: CitizenSessionStore;
  onEvidence?: (entry: DecisionEvidence) => void;
  ids?: () => string;
  now?: () => Date;
  /** Unified owner approval gate for emergency stop, run-id authorization, and spend control. */
  gate?: PaidRequestGate;
  approval?: PaidRequestApproval;
};

type ProviderWithControls = CognitionProvider & {
  recentDecisions: Array<{
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    unverifiedHoldUsd?: number;
  }>;
  permitsLocalFallback(error: unknown): boolean;
  cancelInFlight(): void;
  close(): void;
};

/**
 * The cognition provider for one citizen. It is the only route to that citizen's model, so a manager holding one per
 * citizen cannot send one citizen's prompt to another's session. It keeps no prompts or replies between decisions:
 * what a citizen knows comes from the store's gated reads each time.
 */
export class CitizenCognitionSession implements CognitionProvider {
  readonly name: string;
  private inFlight = false;
  private epoch = 0;
  private suspendedFor: string | undefined;
  private closed = false;
  private lastDecidedByValue: string | undefined;

  constructor(
    readonly assignment: CitizenAssignment,
    readonly sessionId: string,
    private readonly provider: ProviderWithControls,
    private readonly fallback: CognitionProvider | undefined,
    private readonly hooks: {
      correlationId(): string;
      runId(): string;
      now(): Date;
      decided(session: CitizenCognitionSession): void;
      evidence(entry: Omit<DecisionEvidence, "seq" | "runId">): void;
    },
  ) {
    this.name = provider.name;
  }

  get citizenId(): string {
    return this.assignment.citizenId;
  }

  get runId(): string {
    return this.hooks.runId();
  }

  get family(): ProviderFamily {
    return this.assignment.family;
  }

  get lastDecidedBy(): string | undefined {
    return this.lastDecidedByValue;
  }

  async decide(prompt: CognitionPrompt, timeoutMs?: number): Promise<HighLevelDecision> {
    if (this.closed) throw new CitizenRoutingError("CLOSED", `session for ${this.citizenId} is closed`);
    if (this.suspendedFor) {
      throw new CitizenRoutingError("SUSPENDED", `session for ${this.citizenId} is suspended: ${this.suspendedFor}`);
    }
    if (prompt.citizenName !== this.assignment.citizenName) {
      throw new CitizenRoutingError("MISROUTED", `prompt for another citizen reached the session for ${this.citizenId}`);
    }
    if (this.inFlight) throw new CitizenRoutingError("BUSY", `${this.citizenId} already has a decision in flight`);

    const epoch = this.epoch;
    const correlationId = this.hooks.correlationId();
    const startedMs = this.hooks.now().getTime();
    const limit = Math.min(timeoutMs ?? Number.POSITIVE_INFINITY, this.assignment.timeoutMs);
    this.inFlight = true;
    const record = (entry: Pick<DecisionEvidence, "outcome" | "decidedBy" | "goal" | "failure">, usedPrimary: boolean) => {
      const last = usedPrimary ? this.provider.recentDecisions.at(-1) : undefined;
      this.hooks.evidence({
        at: this.hooks.now().toISOString(),
        citizenId: this.citizenId,
        sessionId: this.sessionId,
        family: this.family,
        model: this.assignment.model,
        correlationId,
        latencyMs: this.hooks.now().getTime() - startedMs,
        inputTokens: last?.inputTokens,
        outputTokens: last?.outputTokens,
        estimatedCostUsd: last?.estimatedCostUsd,
        unverifiedHoldUsd: last?.unverifiedHoldUsd,
        ...entry,
      });
    };

    try {
      let decision: HighLevelDecision;
      let decidedBy = this.provider.name;
      try {
        decision = await this.provider.decide(prompt, limit);
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error);
        if (epoch !== this.epoch) {
          record({ outcome: "cancelled", decidedBy: "none", failure }, true);
          throw error;
        }
        if (!this.fallback || !this.provider.permitsLocalFallback(error)) {
          record({ outcome: "failed", decidedBy: "none", failure }, true);
          throw error;
        }
        record({ outcome: "failed", decidedBy: "none", failure }, true);
        decision = await this.fallback.decide(prompt, limit);
        decidedBy = this.fallback.name;
      }
      // Nothing that was cancelled may steer the citizen, even if its reply arrives anyway.
      if (epoch !== this.epoch) {
        record({ outcome: "stale", decidedBy, goal: decision.goal }, decidedBy === this.provider.name);
        throw new CitizenRoutingError("STALE_RESPONSE", `reply for ${this.citizenId} arrived after it was cancelled`);
      }
      const usedPrimary = decidedBy === this.provider.name;
      this.lastDecidedByValue = decidedBy;
      record({ outcome: usedPrimary ? "decided" : "fallback", decidedBy, goal: decision.goal }, usedPrimary);
      if ("runId" in (decision as Record<string, unknown>)) {
        delete (decision as Record<string, unknown>).runId;
      }
      if ("run_id" in (decision as Record<string, unknown>)) {
        delete (decision as Record<string, unknown>).run_id;
      }
      decisionBindings.set(decision, Object.freeze({
        runId: this.hooks.runId(),
        citizenId: this.citizenId,
        correlationId,
        sessionId: this.sessionId,
        provider: decidedBy,
        model: usedPrimary ? this.assignment.model : null,
        family: usedPrimary ? this.family : null,
      }));
      this.hooks.decided(this);
      return decision;
    } finally {
      this.inFlight = false;
    }
  }

  /** Aborts this citizen's work only, for example after death or a change of objective. Any late reply is discarded. */
  cancel(): void {
    this.epoch += 1;
    this.provider.cancelInFlight();
  }

  /** The body disconnected. Refuses new decisions until resume, keeping identity and accounting. */
  suspend(reason: string): void {
    this.suspendedFor = reason;
    this.cancel();
  }

  resume(): void {
    this.suspendedFor = undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancel();
    this.provider.close();
  }
}

export class CitizenProviderRegistry {
  private readonly sessions = new Map<string, CitizenCognitionSession>();
  private readonly accounts = new Map<string, CitizenAccount>();
  private readonly gate: CloudBudgetGate;
  private readonly paidGate?: PaidRequestGate;
  private readonly evidence: DecisionEvidence[] = [];
  private seq = 0;

  /** Exact authority shared with the runtime manager. */
  get ownerGate(): PaidRequestGate | undefined { return this.paidGate; }

  constructor(private readonly options: CitizenRegistryOptions) {
    if (typeof options.runId !== "string" || !options.runId.trim()) {
      throw new Error("CitizenProviderRegistry: runId must be a non-empty string");
    }
    if (options.approval) {
      if (typeof options.approval.runId !== "string" || !options.approval.runId.trim()) {
        throw new Error("CitizenProviderRegistry: approval names no run");
      }
      if (options.approval.runId !== options.runId) {
        throw new Error(
          `CitizenProviderRegistry: approval runId '${options.approval.runId}' does not match registry runId '${options.runId}'`,
        );
      }
    }
    if (options.gate) {
      const gateRunId = options.gate.snapshot.runId;
      if (gateRunId !== undefined && gateRunId !== options.runId) {
        throw new Error(
          `CitizenProviderRegistry: gate approval runId '${gateRunId}' does not match registry runId '${options.runId}'`,
        );
      }
    }
    if (options.allowPaidRequests && (!options.store?.durable || !options.store.claimApproval || !options.store.persistRevocation)) {
      throw new Error("Paid mode requires a durable file-backed authorization store");
    }
    this.paidGate =
      options.gate ??
      (options.approval ? PaidRequestGate.fromApproval(options.approval, { store: options.store, now: options.now, expectedRunId: options.runId }) : options.allowPaidRequests ? PaidRequestGate.denyAll() : undefined);

    if (this.paidGate) {
      this.paidGate.setExpectedRunId(options.runId);
      if (options.store) {
        this.paidGate.setStore(options.store);
      }
    }

    const seen = new Set<string>();
    for (const assignment of options.assignments) {
      if (seen.has(assignment.citizenId)) {
        throw new Error(`citizen ${assignment.citizenId} is assigned twice`);
      }
      seen.add(assignment.citizenId);
      const prior = options.store?.load(assignment.citizenId);
      if (
        prior &&
        (prior.family !== assignment.family ||
          prior.model !== assignment.model ||
          (prior.citizenName && prior.citizenName !== assignment.citizenName))
      ) {
        if (prior.citizenName && prior.citizenName !== assignment.citizenName) {
          throw new Error(
            `citizen ${assignment.citizenId} was named '${prior.citizenName}'; refusing to continue as '${assignment.citizenName}'`,
          );
        }
        throw new Error(
          `citizen ${assignment.citizenId} was ${prior.family}/${prior.model}; refusing to continue as ${assignment.family}/${assignment.model}`,
        );
      }
      assertAssignment(assignment, options);
    }
    const seenEnv = new Set<string>();
    const seenSecrets = new Set<string>();
    for (const assignment of options.assignments) {
      if (seenEnv.has(assignment.credential.env)) {
        throw new Error(`two citizens must not share one credential: ${assignment.credential.env}`);
      }
      seenEnv.add(assignment.credential.env);
      const secret = options.resolveSecret(assignment.credential);
      if (secret) {
        if (seenSecrets.has(secret)) {
          throw new Error(`two citizens must not share one credential (same key resolved)`);
        }
        seenSecrets.add(secret);
      }
    }
    this.gate = new CloudBudgetGate(options.experiment);
    const ids = options.ids ?? (() => crypto.randomUUID());
    const now = options.now ?? (() => new Date());

    const approvalRef = options.approval?.ownerApprovalReference ?? this.paidGate?.snapshot.ownerApprovalReference;
    const isRebootApproved = options.approval?.rebootApproved ?? this.paidGate?.rebootApproved ?? false;

    const storedEnvelope = options.store?.loadEnvelope?.();

    const recoveringOwnerStop = !!storedEnvelope?.revocation && !!approvalRef && !!this.paidGate &&
      !revocationBlocks({runId:options.runId,ownerApprovalReference:approvalRef},storedEnvelope.revocation) &&
      this.paidGate.refusal() === undefined;
    const isPriorOwnerClosure = (reason: string | undefined) => recoveringOwnerStop &&
      reason === `paid request approval was revoked: ${storedEnvelope!.revocation!.reason}`;

    if (storedEnvelope) {
      if (storedEnvelope.revocation && !recoveringOwnerStop) {
        const reason = storedEnvelope.revocation.reason || storedEnvelope.closedReason || "owner emergency stop";
        const fullReason = `paid request approval was revoked: ${reason}`;
        this.gate.close(fullReason);

      } else if (storedEnvelope.closedReason && !isPriorOwnerClosure(storedEnvelope.closedReason)) {
        this.gate.close(storedEnvelope.closedReason);
      } else if (
        (storedEnvelope.activeApprovalReference || approvalRef) &&
        (storedEnvelope.requestsUsed > 0 || storedEnvelope.spendUsd > 0) &&
        (storedEnvelope.lastRunId === options.runId || (approvalRef && storedEnvelope.activeApprovalReference === approvalRef)) &&
        !isRebootApproved
      ) {
        // DEFENSE: Prior dispatched run found without clean closure or fresh explicit reboot authorization.
        const ref = approvalRef ?? storedEnvelope.activeApprovalReference;
        const reason = `cannot resume prior dispatched run '${options.runId}' with unproven prior approval '${ref}'; reboot requires fresh explicit owner approval`;
        this.gate.close(reason);

      } else if (
        storedEnvelope.activeApprovalReference &&
        approvalRef &&
        storedEnvelope.activeApprovalReference === approvalRef &&
        storedEnvelope.lastRunId === options.runId &&
        !isRebootApproved
      ) {
        const reason = `cannot reuse active approval '${approvalRef}' for run '${options.runId}'; reboot requires fresh explicit owner approval`;
        this.gate.close(reason);

      }
    }

    if (this.paidGate?.signal.aborted) {
      const state=this.paidGate.snapshot;
      this.gate.close(state.blockedFor ?? `paid request approval was revoked: ${state.revokedFor}`);
    }

    const bootBlocked = this.paidGate?.signal.aborted === true || (this.gate.snapshot.closedReason !== undefined && !isRebootApproved);

    const restored = options.assignments.map((assignment) => {
      const prior = options.store?.load(assignment.citizenId);
      if (
        prior &&
        (prior.family !== assignment.family ||
          prior.model !== assignment.model ||
          (prior.citizenName && prior.citizenName !== assignment.citizenName))
      ) {
        if (prior.citizenName && prior.citizenName !== assignment.citizenName) {
          throw new Error(
            `citizen ${assignment.citizenId} was named '${prior.citizenName}'; refusing to continue as '${assignment.citizenName}'`,
          );
        }
        throw new Error(
          `citizen ${assignment.citizenId} was ${prior.family}/${prior.model}; refusing to continue as ${assignment.family}/${assignment.model}`,
        );
      }
      return { assignment, prior };
    });

    // Reconcile envelope against citizen accounts (PR #108 B3: prevent silent reset from missing citizen records)
    if (
      storedEnvelope &&
      (storedEnvelope.requestsUsed > 0 || storedEnvelope.spendUsd > 0 || storedEnvelope.heldUsd > 0)
    ) {
      for (const { assignment, prior } of restored) {
        if (!prior) {
          throw new Error(
            `stored budget envelope shows spend (${storedEnvelope.requestsUsed} requests, $${storedEnvelope.spendUsd}), but citizen ${assignment.citizenId} has no record; refusing to start with lost account history`,
          );
        }
      }
      const sumRequests = restored.reduce((acc, r) => acc + (r.prior?.account.requests ?? 0), 0);
      const sumSpend = restored.reduce((acc, r) => acc + (r.prior?.account.estimatedSpendUsd ?? 0), 0);
      const sumHeld = restored.reduce(
        (acc, r) => acc + (r.prior?.account.unverifiedHoldUsd ?? 0) + (r.prior?.account.reservedUsd ?? 0),
        0,
      );
      if (
        sumRequests < storedEnvelope.requestsUsed ||
        sumSpend < storedEnvelope.spendUsd - 1e-6 ||
        sumHeld < storedEnvelope.heldUsd - 1e-6
      ) {
        throw new Error(
          `stored citizen records account for ${sumRequests} requests / $${sumSpend} (held $${sumHeld}), which is less than envelope totals (${storedEnvelope.requestsUsed} requests / $${storedEnvelope.spendUsd}, held $${storedEnvelope.heldUsd}); refusing inconsistent state`,
        );
      }
    }

    // A restart must not reset spending or reopen a closure, even if restarting under a different runId.
    // Work that was in flight may have been billed, so it stays as a hold.
    for (const { prior } of restored) {
      if (prior) {
        const closure: unknown = prior.experimentClosedReason;
        if (closure !== undefined) {
          if (typeof closure !== "string" || !closure.trim()) throw new Error("stored budget closure is malformed");
          if (!isPriorOwnerClosure(closure)) this.gate.close(closure);
        }
        prior.account.unverifiedHoldUsd += prior.account.reservedUsd;
        prior.account.reservedUsd = 0;
        this.gate.restoreCommitted({
          spendUsd: prior.account.estimatedSpendUsd,
          heldUsd: prior.account.unverifiedHoldUsd,
          requestsUsed: prior.account.requests,
        });
      }
    }

    const records: Array<() => CitizenSessionRecord> = [];
    let closurePersisted = false;
    for (const { assignment, prior } of restored) {
      const account = prior ? { ...prior.account } : emptyCitizenAccount();
      const sessionId =
        prior && prior.runId === options.runId ? prior.sessionId : `${options.runId}:${assignment.citizenId}:${ids()}`;
      let decisions = prior?.decisions ?? 0;
      const record = (): CitizenSessionRecord => ({
        schemaVersion: 1,
        runId: options.runId,
        citizenId: assignment.citizenId,
        citizenName: assignment.citizenName,
        family: assignment.family,
        model: assignment.model,
        sessionId,
        decisions,
        account,
        experimentClosedReason: this.gate.snapshot.closedReason,
      });
      records.push(record);
      const persist = (): boolean => {
        if (bootBlocked) return false;
        if (!options.store) return true;
        try {
          options.store.save(record());
          const snap = this.gate.snapshot;
          let currentEnv: BudgetEnvelopeRecord | undefined;
          try {
            currentEnv = options.store.loadEnvelope?.();
          } catch {
            // Read error
          }
          options.store.saveEnvelope?.({
            schemaVersion: 1,
            spendAllowanceUsd: snap.spendAllowanceUsd,
            maxRequests: snap.maxRequestsPerRun,
            spendUsd: snap.spendUsd,
            heldUsd: snap.heldUsd,
            requestsUsed: snap.requestsUsed,
            closedReason: snap.closedReason ?? (isPriorOwnerClosure(currentEnv?.closedReason) ? undefined : currentEnv?.closedReason),
            revocation: currentEnv?.revocation,
            activeApprovalReference: approvalRef ?? currentEnv?.activeApprovalReference,
            lastRunId: options.runId,
            updatedAt: now().toISOString(),
          });
          // The first save that sees a closure writes it to every citizen, so no single record is the only copy.
          if (this.gate.snapshot.closedReason && !closurePersisted) {
            for (const write of records) options.store?.save(write());
            closurePersisted = true;
          }
          return true;
        } catch {
          // A restart could now forget spending. Work not yet sent is refused, and work already sent can only settle.
          this.gate.close("cloud admissions closed for this run: session accounting could not be persisted");
          return false;
        }
      };
      const budget = new CitizenBudgetView(this.gate, assignment.limits ?? {}, account, persist);
      const apiKey = options.resolveSecret(assignment.credential)!;
      const session = new CitizenCognitionSession(
        assignment,
        sessionId,
        buildProvider(assignment, apiKey, budget, options, this.paidGate),
        buildFallback(assignment),
        {
          correlationId: ids,
          runId: () => options.runId,
          now,
          decided: () => {
            decisions += 1;
            persist();
          },
          evidence: (entry) => {
            const isSimulated = !options.allowPaidRequests || Boolean(options.fetchImpl);
            const full: DecisionEvidence = {
              seq: (this.seq += 1),
              runId: options.runId,
              ...(isSimulated ? { transport: "simulated" } : {}),
              ...entry,
            };
            this.evidence.push(full);
            options.onEvidence?.(full);
          },
        },
      );
      this.sessions.set(assignment.citizenId, session);
      this.accounts.set(assignment.citizenId, account);
      persist();
    }

    if (this.paidGate) {
      this.paidGate.onRevoke((reason) => {
        const fullReason=`paid request approval was revoked: ${reason}`;
        this.gate.close(fullReason);
        // The owner gate alone writes the authoritative revocation record. Do not replay or timestamp it here.
        for (const write of records) {
          try { options.store?.save({...write(),experimentClosedReason:fullReason}); }
          catch { /* Gate still aborts and reports failed durability. */ }
        }
      });
    }
  }

  /** There is deliberately no default: an unassigned citizen gets an error, never another citizen's model. */
  providerFor(citizenId: string): CitizenCognitionSession {
    const session = this.sessions.get(citizenId);
    if (!session) throw new CitizenRoutingError("UNASSIGNED", `citizen ${citizenId} has no provider assignment`);
    return session;
  }

  citizenIds(): string[] {
    return [...this.sessions.keys()];
  }

  /** Copies, so a caller cannot change the accounting. */
  accounting() {
    return {
      experiment: this.gate.snapshot,
      citizens: Object.fromEntries([...this.accounts].map(([id, account]) => [id, { ...account }])),
    };
  }

  evidenceLog(): DecisionEvidence[] {
    return this.evidence.map((entry) => ({ ...entry }));
  }

  closeAll(): void {
    for (const session of this.sessions.values()) session.close();
  }
}

function assertAssignment(assignment: CitizenAssignment, options: CitizenRegistryOptions): void {
  const { citizenId, family, model } = assignment;
  const allowed = family === "gpt" ? isAllowedOpenAiModel(model) : family === "claude" && isAllowedClaudeModel(model);
  if (!allowed) throw new Error(`citizen ${citizenId}: '${model}' is not an allowed ${family} model`);
  if (!hasCloudModelPrice(model)) throw new Error(`citizen ${citizenId}: no configured price for '${model}'`);
  if (assignment.model === "gpt-6-luna" && !assignment.effort) {
    throw new Error(`citizen ${citizenId}: effort is required for gpt-6-luna`);
  }
  if (family === "gpt" && assignment.effort) {
    if (assignment.model !== "gpt-6-luna") {
      throw new Error(`citizen ${citizenId}: effort is not a setting for the allowed GPT models`);
    }
    if (assignment.effort !== "low" && assignment.effort !== "medium" && assignment.effort !== "high") {
      throw new Error(`citizen ${citizenId}: effort '${assignment.effort}' is not valid for gpt-6-luna`);
    }
  }
  if (assignment.model === "gpt-6-luna" && assignment.maxInputTokens !== undefined && assignment.maxInputTokens > 272_000) {
    throw new Error(`citizen ${citizenId}: prompt limit ${assignment.maxInputTokens} exceeds gpt-6-luna standard 272K token tier`);
  }
  const secret = options.resolveSecret(assignment.credential);
  if (!secret?.trim()) {
    throw new Error(`citizen ${citizenId}: credential ${assignment.credential.env} is not set`);
  }
  if (options.allowPaidRequests && !options.fetchImpl && /synthetic/i.test(secret)) {
    throw new Error(`citizen ${citizenId}: credential ${assignment.credential.env} is synthetic and cannot authorize real paid network dispatch`);
  }
  // An injected transport cannot relax credential format checks in paid mode.
  const isSyntheticOffline = !options.allowPaidRequests && Boolean(options.fetchImpl || options.claudeTransportFor) && /synthetic/i.test(secret);
  if (!isSyntheticOffline) {
    if (family === "gpt" && !isOpenAiApiKeyFormat(secret)) {
      throw new Error(`citizen ${citizenId}: credential ${assignment.credential.env} is not an allowed OpenAI Platform API key format`);
    }
    if (family === "claude" && !isClaudeApiKeyFormat(secret)) {
      throw new Error(`citizen ${citizenId}: credential ${assignment.credential.env} is not an allowed Claude Console API key format`);
    }
  } else {
    if (secret.startsWith("eyJ") || secret.startsWith("sess-") || (family === "gpt" && secret.startsWith("sk-ant-"))) {
      throw new Error(`citizen ${citizenId}: credential ${assignment.credential.env} is not an allowed ${family} key format`);
    }
  }
  if (family === "gpt" && !options.fetchImpl && !options.allowPaidRequests) {
    throw new Error(`citizen ${citizenId}: paid requests are not enabled and no offline fetch was supplied`);
  }
  if (family === "claude" && !options.claudeTransportFor) {
    throw new Error(`citizen ${citizenId}: no Claude transport was supplied, and none ships with this repository`);
  }
  if (assignment.fallback?.kind === "loopback-ollama") {
    let hostname: string;
    try {
      hostname = new URL(assignment.fallback.host).hostname;
    } catch {
      throw new Error(`citizen ${citizenId}: fallback Ollama host is not a valid URL`);
    }
    if (!isLoopbackHostname(hostname)) throw new Error(`citizen ${citizenId}: fallback Ollama host must be loopback`);
  }
}

function buildProvider(
  assignment: CitizenAssignment,
  apiKey: string,
  budget: CitizenBudgetView,
  options: CitizenRegistryOptions,
  paidGate?: PaidRequestGate,
): ProviderWithControls {
  const explicitGate = paidGate ?? options.gate;
  const shared = {
    model: assignment.model,
    timeoutMs: assignment.timeoutMs,
    maxInputTokens: assignment.maxInputTokens,
    maxOutputTokens: assignment.maxOutputTokens,
    maxRetries: assignment.maxRetries,
    apiKey,
    budget,
    gate: explicitGate,
    runId: options.runId,
  };
  if (assignment.family === "gpt") {
    return new OpenAiResponsesProvider({
      ...shared,
      effort: assignment.effort as "low" | "medium" | "high" | undefined,
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: options.fetchImpl,
      allowOfflineTestCredential: !options.allowPaidRequests && Boolean(options.fetchImpl),
      retryBaseDelayMs: options.retryBaseDelayMs,
      gate: explicitGate ?? (options.allowPaidRequests ? PaidRequestGate.denyAll() : undefined),
    });
  }
  const transport = options.claudeTransportFor!(assignment, apiKey);
  if (transport.paid && !options.allowPaidRequests) {
    throw new Error(`citizen ${assignment.citizenId}: a paid Claude transport needs allowPaidRequests`);
  }
  return new ClaudeMessagesProvider({
    ...shared,
    effort: assignment.effort,
    transport,
    retryBaseDelayMs: options.retryBaseDelayMs,
    gate: explicitGate ?? (options.allowPaidRequests && !transport.ownsGate ? PaidRequestGate.denyAll() : explicitGate),
  });
}

function buildFallback(assignment: CitizenAssignment): CognitionProvider | undefined {
  const fallback = assignment.fallback ?? { kind: "none" as const };
  if (fallback.kind === "heuristic") return new HeuristicProvider();
  if (fallback.kind === "loopback-ollama") return new OllamaProvider(fallback.host, fallback.model);
  return undefined;
}

export type RuntimeDecisionBinding = Readonly<{ runId: string; citizenId: string; correlationId: string;
  sessionId: string; provider: string; model: string | null; family: ProviderFamily | null }>;
// Out-of-band identity: model JSON, spread copies and caller-supplied fields cannot create a binding.
const decisionBindings = new WeakMap<HighLevelDecision, RuntimeDecisionBinding>();
export function runtimeDecisionBinding(decision: HighLevelDecision): RuntimeDecisionBinding | undefined {
  return decisionBindings.get(decision);
}
