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
};

export class CloudDecisionLedger {
  private readonly records: CloudDecisionRecord[] = [];

  constructor(
    private readonly maxRecent = 200,
    /** Observer bookkeeping. It can never fail or change a decision. */
    private readonly onRecord?: (record: CloudDecisionRecord) => void,
  ) {}

  push(record: CloudDecisionRecord): void {
    this.records.push(record);
    if (this.records.length > this.maxRecent) {
      this.records.shift();
    }
    try {
      this.onRecord?.(record);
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
