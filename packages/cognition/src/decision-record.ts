import { redactSecrets } from "@civ/shared";

/** The words of one request, for the observer. Never headers, keys or approvals. */
export type SentPrompt = {
  /** The same id as the CloudDecisionRecord of this request. */
  id: string;
  citizenId?: string;
  citizenName: string;
  system: string;
  user: string;
};

export type PromptObserver = {
  /** Called once per request, just before its first attempt leaves. A retry sends the same text. */
  sending(prompt: SentPrompt): void;
  /** A limit or gate stopped that first attempt, so nothing left after all. */
  notSent(prompt: Pick<SentPrompt, "id" | "citizenId" | "citizenName">): void;
};

export type ReplyRepair = "priority" | "reason";

export type CloudDecisionRecord = {
  id: string;
  citizenId?: string;
  citizenName: string;
  provider: string;
  model: string;
  requestId?: string;
  trigger: string;
  startedAt: string;
  completedAt?: string;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Estimated from provider-reported usage only. */
  estimatedCostUsd?: number;
  /** Conservative hold for attempts that reported no usage. Not confirmed billing. */
  unverifiedHoldUsd?: number;
  ok: boolean;
  /** Refused here (a limit or gate), so nothing reached the provider. */
  notSent?: boolean;
  failureReason?: string;
  acceptedGoal?: string;
  rejectedGoal?: string;
  httpStatus?: number;
  /** Local models only: parts of an accepted reply that broke a rule and were put right (local-ollama.ts). */
  repairs?: ReplyRepair[];
};

export class CloudDecisionLedger {
  private readonly records: CloudDecisionRecord[] = [];

  constructor(
    private readonly maxRecent = 200,
    /** Observer bookkeeping. It can never fail or change a decision. */
    private readonly onRecord?: (record: CloudDecisionRecord) => void,
    private readonly prompts?: PromptObserver,
  ) {}

  sending(prompt: SentPrompt, secrets: readonly string[] = []): void {
    this.observe(() =>
      this.prompts?.sending({
        ...prompt,
        system: redactSecrets(prompt.system, secrets),
        user: redactSecrets(prompt.user, secrets),
      }),
    );
  }

  notSent(prompt: Pick<SentPrompt, "id" | "citizenName">): void {
    this.observe(() => this.prompts?.notSent(prompt));
  }

  push(record: CloudDecisionRecord): void {
    this.records.push(record);
    if (this.records.length > this.maxRecent) {
      this.records.shift();
    }
    this.observe(() => this.onRecord?.(record));
  }

  private observe(call: () => void): void {
    try {
      call();
    } catch (error) {
      console.error(`[ledger] observer failed: ${String(error)}`);
    }
  }

  recent(limit = 50): CloudDecisionRecord[] {
    return this.records.slice(-limit);
  }

  /** Redacted JSON for tests/logs — never includes API keys. */
  toRedactedJson(limit = 20): string {
    return JSON.stringify(this.recent(limit));
  }
}
