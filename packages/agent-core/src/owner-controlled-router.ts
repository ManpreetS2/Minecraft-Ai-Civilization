import { CitizenProviderRegistry, type CitizenRegistryOptions, type PaidRequestGate } from "@civ/cognition/routing";
import type { AgentManagerHooks } from "./manager.js";

/** Trusted composition only. No credentials or approval records are constructed here. */
export function ownerControlledRouter(options: CitizenRegistryOptions & { gate: PaidRequestGate }):
  Pick<AgentManagerHooks, "cognitionRouter" | "ownerGate"> {
  if (!options.runId.trim() || (options.gate.snapshot.runId !== undefined && options.gate.snapshot.runId !== options.runId)) {
    throw new Error("Owner gate and registry run ID mismatch");
  }
  return { cognitionRouter: new CitizenProviderRegistry(options), ownerGate: options.gate };
}
