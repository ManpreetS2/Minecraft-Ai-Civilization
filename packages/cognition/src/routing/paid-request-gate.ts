/**
 * The last check before a paid provider request leaves this process. It denies unless the owner approved this exact run,
 * and it is consulted for every attempt rather than once at startup.
 *
 * Two independent things must agree: an approval record supplied by code, and an environment variable the owner sets
 * for this launch naming the same run. A code path alone cannot enable spending, and neither can a stray variable.
 * This guards against accidents, not against code that sets both. The approval reference is recorded, not authenticated.
 */
export const PAID_RUN_APPROVAL_ENV = "CIV_APPROVE_PAID_RUN";

export type PaidRequestApproval = {
  ownerApprovalReference: string;
  runId: string;
  /** Total attempts this approval covers, across all citizens. */
  maxRequests: number;
  /** ISO timestamp. An approval without an expiry would outlive the decision that granted it. */
  expiresAt: string;
  /** Explicit owner reauthorization to resume a previously active run across process reboot. */
  rebootApproved?: boolean;
};

export type BudgetRevocationRecord = {
  revokedAt: string;
  reason: string;
  ownerApprovalReference?: string;
  runId?: string;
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
  lastRunId: string;
  updatedAt: string;
};

export type PaidRequestGateSessionStore = {
  loadEnvelope?(): BudgetEnvelopeRecord | undefined;
  saveEnvelope?(envelope: BudgetEnvelopeRecord): void;
};

export type PaidRequestGateSnapshot = {
  approved: boolean;
  ownerApprovalReference?: string;
  runId?: string;
  expectedRunId?: string;
  requestsTaken: number;
  maxRequests: number;
  denied: number;
  revokedFor?: string;
  revocationPersisted?: boolean;
  durable?: boolean;
};

export type PaidRequestGateOptions = {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  store?: PaidRequestGateSessionStore;
  onRevoke?: (reason: string, approval?: PaidRequestApproval) => void;
  expectedRunId?: string;
};

export class PaidRequestGate {
  private taken = 0;
  private denied = 0;
  private revokedFor: string | undefined;
  private revocationPersisted?: boolean;
  private readonly abortController = new AbortController();
  private store?: PaidRequestGateSessionStore;
  private readonly revokeListeners: Array<(reason: string, approval?: PaidRequestApproval) => void> = [];
  private expectedRunId?: string;

  private constructor(
    private readonly approval: PaidRequestApproval | undefined,
    private readonly env: Record<string, string | undefined>,
    private readonly now: () => Date,
    options: PaidRequestGateOptions = {},
  ) {
    this.store = options.store;
    this.expectedRunId = options.expectedRunId;
    if (this.expectedRunId && this.approval && this.approval.runId !== this.expectedRunId) {
      this.revoke(`approval runId '${this.approval.runId}' does not match expected runId '${this.expectedRunId}'`);
    }
    if (options.onRevoke) {
      this.revokeListeners.push(options.onRevoke);
    }
    if (this.store && this.approval) {
      this.checkStoreRevocation(this.approval);
    }
  }

  setExpectedRunId(runId: string): void {
    if (typeof runId !== "string" || !runId.trim()) {
      throw new Error("runId must be a non-empty string");
    }
    if (this.approval && this.approval.runId !== runId) {
      this.revoke(`approval runId '${this.approval.runId}' does not match runtime runId '${runId}'`);
    }
    this.expectedRunId = runId;
  }

  /** The default. Every request is refused. */
  static denyAll(): PaidRequestGate {
    return new PaidRequestGate(undefined, {}, () => new Date());
  }

  /** Malformed approvals are not errors here: they produce a gate that denies and says why. */
  static fromApproval(
    approval: PaidRequestApproval | undefined,
    options: PaidRequestGateOptions = {},
  ): PaidRequestGate {
    return new PaidRequestGate(
      approval,
      options.env ?? process.env,
      options.now ?? (() => new Date()),
      options,
    );
  }

  setStore(store: PaidRequestGateSessionStore): void {
    this.store = store;
    if (this.approval) {
      this.checkStoreRevocation(this.approval);
    }
  }

  onRevoke(listener: (reason: string, approval?: PaidRequestApproval) => void): () => void {
    this.revokeListeners.push(listener);
    if (this.revokedFor) {
      try {
        listener(this.revokedFor, this.approval);
      } catch {
        // Fail closed
      }
    }
    return () => {
      const idx = this.revokeListeners.indexOf(listener);
      if (idx >= 0) this.revokeListeners.splice(idx, 1);
    };
  }

  private checkStoreRevocation(approval: PaidRequestApproval): void {
    try {
      const envelope = this.store?.loadEnvelope?.();
      if (envelope) {
        if (envelope.revocation) {
          if (
            envelope.revocation.ownerApprovalReference === approval.ownerApprovalReference ||
            envelope.revocation.runId === approval.runId ||
            envelope.lastRunId === approval.runId
          ) {
            const reason = envelope.revocation.reason || "prior emergency revocation";
            this.revokedFor = reason;
            this.revocationPersisted = true;
            if (!this.abortController.signal.aborted) {
              this.abortController.abort(new Error(`paid request approval was revoked: ${reason}`));
            }
          }
        } else if (envelope.closedReason?.includes("revok")) {
          if (envelope.lastRunId === approval.runId) {
            const reason = envelope.closedReason;
            this.revokedFor = reason;
            this.revocationPersisted = true;
            if (!this.abortController.signal.aborted) {
              this.abortController.abort(new Error(reason));
            }
          }
        } else if (
          (envelope.requestsUsed > 0 || envelope.spendUsd > 0) &&
          (envelope.lastRunId === approval.runId || envelope.activeApprovalReference === approval.ownerApprovalReference) &&
          !approval.rebootApproved
        ) {
          const reason = `cannot resume prior dispatched run '${approval.runId}' with unproven prior approval '${approval.ownerApprovalReference}'; reboot requires fresh explicit owner approval`;
          this.revokedFor = reason;
          this.revocationPersisted = false;
          if (!this.abortController.signal.aborted) {
            this.abortController.abort(new Error(reason));
          }
        } else if (
          envelope.activeApprovalReference === approval.ownerApprovalReference &&
          envelope.lastRunId === approval.runId &&
          !approval.rebootApproved
        ) {
          const reason = `cannot reuse active approval '${approval.ownerApprovalReference}' for run '${approval.runId}'; reboot requires fresh explicit owner approval`;
          this.revokedFor = reason;
          this.revocationPersisted = false;
          if (!this.abortController.signal.aborted) {
            this.abortController.abort(new Error(reason));
          }
        }
      }
    } catch {
      this.revokedFor = "failed to read persisted session store during revocation check";
      this.revocationPersisted = false;
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(new Error(this.revokedFor));
      }
    }
  }

  /** Why a request may not be sent now, or undefined. Takes nothing. */
  refusal(expectedRunId?: string): string | undefined {
    const approval = this.approval;
    if (!approval) return "paid requests are not approved";
    if (this.revokedFor) return `paid request approval was revoked: ${this.revokedFor}`;
    if (typeof approval.ownerApprovalReference !== "string" || !approval.ownerApprovalReference.trim()) {
      return "no owner approval reference was supplied";
    }
    if (typeof approval.runId !== "string" || !approval.runId.trim()) return "the approval names no run";
    const targetRun = expectedRunId ?? this.expectedRunId;
    if (targetRun !== undefined && approval.runId !== targetRun) {
      return `approval runId '${approval.runId}' does not match runtime runId '${targetRun}'`;
    }
    if (this.env[PAID_RUN_APPROVAL_ENV] !== approval.runId) {
      return `${PAID_RUN_APPROVAL_ENV} does not name this run`;
    }
    if (!Number.isSafeInteger(approval.maxRequests) || approval.maxRequests < 1) {
      return "the approval has no valid request ceiling";
    }
    const expires = Date.parse(approval.expiresAt);
    if (!Number.isFinite(expires)) return "the approval has no valid expiry";
    if (this.now().getTime() >= expires) return "the approval has expired";
    if (this.taken >= approval.maxRequests) return "the approved request ceiling is used up";
    return undefined;
  }

  /** Claims one attempt, immediately before sending. Returns why it was refused, or undefined. */
  take(expectedRunId?: string): string | undefined {
    const refusal = this.refusal(expectedRunId);
    if (refusal) {
      this.denied += 1;
      return refusal;
    }
    this.taken += 1;
    return undefined;
  }

  /** Abort signal that fires immediately when revoke() is called. */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /** Permanent for this gate. Use it when a run is stopped or something looks wrong. Returns whether revocation was durably persisted. */
  revoke(reason: string): { persisted: boolean } {
    this.revokedFor ??= reason;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(`paid request approval was revoked: ${reason}`));
    }
    // 1. Synchronously notify registered listeners
    for (const listener of this.revokeListeners) {
      try {
        listener(reason, this.approval);
      } catch {
        // Crash during revocation fails closed
      }
    }
    // 2. Synchronously persist to store if attached
    let persisted = false;
    if (this.store) {
      try {
        const existing = this.store.loadEnvelope?.() ?? {
          schemaVersion: 1,
          spendAllowanceUsd: 0,
          maxRequests: this.approval?.maxRequests ?? 0,
          spendUsd: 0,
          heldUsd: 0,
          requestsUsed: this.taken,
          lastRunId: this.approval?.runId ?? "unknown",
          updatedAt: this.now().toISOString(),
        };
        const fullReason = `paid request approval was revoked: ${reason}`;
        this.store.saveEnvelope?.({
          ...existing,
          closedReason: fullReason,
          revocation: {
            revokedAt: this.now().toISOString(),
            reason,
            ownerApprovalReference: this.approval?.ownerApprovalReference,
            runId: this.approval?.runId,
          },
          activeApprovalReference: this.approval?.ownerApprovalReference ?? existing.activeApprovalReference,
          updatedAt: this.now().toISOString(),
        });
        persisted = true;
      } catch {
        // Disk / storage failure during revocation: in-memory cancelled, but durable persistence failed
        persisted = false;
      }
    } else {
      persisted = false;
    }
    this.revocationPersisted = persisted;
    return { persisted };
  }

  isRevoked(): boolean {
    return this.revokedFor !== undefined;
  }

  get snapshot(): PaidRequestGateSnapshot {
    return {
      approved: this.refusal() === undefined,
      ownerApprovalReference: this.approval?.ownerApprovalReference,
      runId: this.approval?.runId,
      expectedRunId: this.expectedRunId,
      requestsTaken: this.taken,
      maxRequests: this.approval?.maxRequests ?? 0,
      denied: this.denied,
      revokedFor: this.revokedFor,
      revocationPersisted: this.revokedFor ? (this.revocationPersisted ?? false) : undefined,
      durable: this.revokedFor ? (this.revocationPersisted ?? false) : undefined,
    };
  }
}

/**
 * Only an OpenAI Platform API key may authenticate these requests.
 * Browser session tokens or JWTs (such as ChatGPT subscription session tokens starting with 'eyJ'),
 * session IDs ('sess-'), Claude keys ('sk-ant-'), or non-API tokens are rejected before any network use.
 */
export function isOpenAiApiKeyFormat(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  if (trimmed.startsWith("eyJ")) return false;
  if (trimmed.startsWith("sess-")) return false;
  if (trimmed.startsWith("sk-ant-")) return false;
  return /^sk-[a-zA-Z0-9_-]{3,}$/.test(trimmed);
}

/**
 * Only a Claude Console API key may authenticate these requests. OAuth tokens from a Claude subscription or Claude Code
 * (`sk-ant-oat...`) and admin keys (`sk-ant-admin...`) are refused. Checks the prefix only, not that the key is valid.
 */
export function isClaudeApiKeyFormat(value: string | undefined): boolean {
  return typeof value === "string" && /^sk-ant-api\d*-\S+$/.test(value);
}

export function assertOpenAiCredential(apiKey: string): void {
  if (!isOpenAiApiKeyFormat(apiKey)) {
    throw new Error("Invalid OpenAI Platform API key format");
  }
}

export function assertClaudeCredential(apiKey: string): void {
  if (!isClaudeApiKeyFormat(apiKey)) {
    throw new Error("Invalid Claude Console API key format");
  }
}
