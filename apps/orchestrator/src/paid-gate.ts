import { join } from "node:path";
import { acquireRunLock } from "@civ/agent-core";
import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "@civ/cognition";
import type { AppConfig } from "@civ/shared";

/** An approval typed for one launch does not stay good for longer than this. */
const APPROVAL_MS = 12 * 60 * 60_000;

/**
 * The per-run approval for `pnpm sim:start` with a cloud provider: the console variable must name SIM_RUN_ID. Pass the
 * variable as it was before any .env file was loaded, so a file cannot approve spending.
 */
export function paidGateFor(
  config: AppConfig,
  approval: string | undefined,
  now: () => Date = () => new Date(),
): PaidRequestGate {
  return PaidRequestGate.fromApproval(
    config.SIM_RUN_ID
      ? {
          ownerApprovalReference: `${PAID_RUN_APPROVAL_ENV} typed for this launch`,
          runId: config.SIM_RUN_ID,
          maxRequests: config.CLOUD_MAX_REQUESTS_PER_RUN,
          expiresAt: new Date(now().getTime() + APPROVAL_MS).toISOString(),
        }
      : undefined,
    { env: { [PAID_RUN_APPROVAL_ENV]: approval }, now },
  );
}

/** What to tell the operator when cloud thinking is configured but no request may be sent. */
export function paidRefusalNotice(config: AppConfig, gate: PaidRequestGate): string | undefined {
  const cloud = config.LLM_ENABLED && config.LLM_PROVIDER === "openai" && config.CLOUD_LLM_ENABLED;
  const refusal = cloud ? gate.refusal() : undefined;
  return refusal
    ? `[paid] no cloud request will be sent: ${refusal}. To approve a run, set SIM_RUN_ID and type ` +
        `${PAID_RUN_APPROVAL_ENV}=<that id> in this console before starting.`
    : undefined;
}

/**
 * Refuses to start when another process is already spending under the same approved run id: each would count from zero
 * and could use the whole request ceiling. Held until this process exits, unless the returned function is called.
 */
export function holdPaidRun(gate: PaidRequestGate, lockDir: string): (() => void) | undefined {
  if (gate.refusal() !== undefined || !gate.runId) return undefined;
  const file = `paid-run-${encodeURIComponent(gate.runId).replaceAll("*", "%2A")}.lock`;
  const release = acquireRunLock(join(lockDir, file));
  if (!release) throw new Error(`paid run '${gate.runId}' is already running in another window`);
  return release;
}
