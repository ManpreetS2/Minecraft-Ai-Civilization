import { PaidRequestGate } from "@civ/cognition";
import type { AppConfig } from "@civ/shared";

/**
 * The legacy simulation launcher does not own the demo's persistent spending record. It must never
 * authorize paid requests, even if a matching demo approval is present in the environment.
 */
export function paidGateForSimStart(): PaidRequestGate {
  return PaidRequestGate.denyAll();
}

export function paidRefusalNotice(config: AppConfig): string | undefined {
  const cloud = config.LLM_ENABLED && config.LLM_PROVIDER === "openai" && config.CLOUD_LLM_ENABLED;
  return cloud
    ? "[paid] no cloud request will be sent: sim:start does not authorize paid inference. " +
        "Use the separately approved demo launcher (docs/DEMO-RUNBOOK.md) for paid trials."
    : undefined;
}
