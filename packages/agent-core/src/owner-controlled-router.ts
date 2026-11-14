import { CitizenProviderRegistry, type CitizenRegistryOptions, type PaidRequestGate } from "@civ/cognition/routing";
import type { AgentManagerHooks } from "./manager.js";

/** Trusted composition only. Secrets, approvals and durable revocation remain provider-owned. */
export function ownerControlledRouter(options: CitizenRegistryOptions & { gate: PaidRequestGate }):
  Pick<AgentManagerHooks, "cognitionRouter" | "ownerGate" | "roster" | "cognitionRunId"> {
  const runId = options.runId;
  if (typeof runId !== "string" || !runId.trim() ||
      (options.gate.snapshot.runId !== undefined && options.gate.snapshot.runId !== runId)) {
    throw new Error("Owner gate and registry run ID mismatch");
  }
  const assignments = options.assignments.map((assignment) => ({
    ...assignment, credential: { ...assignment.credential },
    ...(assignment.limits ? { limits: { ...assignment.limits } } : {}),
    ...(assignment.fallback ? { fallback: { ...assignment.fallback } } : {}),
  }));
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const assignment of assignments) {
    if (typeof assignment.citizenId !== "string" || !assignment.citizenId.trim() || ids.has(assignment.citizenId) ||
        typeof assignment.citizenName !== "string" || !/^[A-Za-z0-9_]{3,16}$/.test(assignment.citizenName) ||
        names.has(assignment.citizenName.toLowerCase())) {
      throw new Error("Invalid or duplicate runtime citizen identity");
    }
    ids.add(assignment.citizenId);
    names.add(assignment.citizenName.toLowerCase());
    const prior = options.store?.load(assignment.citizenId);
    if (prior && prior.citizenName !== assignment.citizenName) {
      throw new Error("Persisted citizen name conflicts with runtime roster");
    }
  }
  const registry = new CitizenProviderRegistry({ ...options, assignments, experiment: { ...options.experiment } });
  return {
    cognitionRouter: registry,
    ownerGate: options.gate,
    cognitionRunId: runId,
    roster: assignments.map((assignment) => ({ id: assignment.citizenId, name: assignment.citizenName })),
  };
}
