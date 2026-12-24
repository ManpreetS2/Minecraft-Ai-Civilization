import { PaidRequestGate } from "@civ/cognition";
import { credentialProblem } from "@civ/cognition/routing";
import type { AppConfig } from "@civ/shared";

const usesCloud = (config: AppConfig): boolean =>
  config.LLM_ENABLED && config.LLM_PROVIDER === "openai" && config.CLOUD_LLM_ENABLED;

/**
 * The legacy simulation launcher does not own the demo's persistent spending record. It must never
 * authorize paid requests, even if a matching demo approval is present in the environment.
 */
export function paidGateForSimStart(): PaidRequestGate {
  return PaidRequestGate.denyAll();
}

export function paidRefusalNotice(config: AppConfig): string | undefined {
  return usesCloud(config)
    ? "[paid] no cloud request will be sent: sim:start does not authorize paid inference. " +
        "Use the separately approved demo launcher (docs/DEMO-RUNBOOK.md) for paid trials."
    : undefined;
}

/** Throws when the configured model needs a key and the one set cannot be a key. Same check as the demo launcher. */
export function assertUsableKey(config: AppConfig): void {
  const problem = usesCloud(config)
    ? credentialProblem("OPENAI_API_KEY", config.OPENAI_API_KEY)
    : undefined;
  if (problem) throw new Error(problem);
}
