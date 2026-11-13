import { expect, it } from "vitest";
import { runtimeDecisionBinding } from "./citizen-registry.js";
import { offlineRegistry, OFFLINE_2V2_ASSIGNMENTS } from "./offline-fixture.js";

it("four citizens retain distinct runtime bindings that JSON and copied decisions cannot forge", async () => {
  const fixture = offlineRegistry();
  try {
    const correlations = new Set<string>();
    for (const assignment of OFFLINE_2V2_ASSIGNMENTS) {
      const decision = await fixture.registry.providerFor(assignment.citizenId).decide({
        citizenName: assignment.citizenName,
        health: 20, hunger: 14, inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [],
      });
      const binding = runtimeDecisionBinding(decision);
      expect(binding).toMatchObject({
        runId: "offline-run", citizenId: assignment.citizenId,
        family: assignment.family, model: assignment.model,
      });
      expect(Object.isFrozen(binding)).toBe(true);
      const evidence = fixture.registry.evidenceLog().find(e => e.correlationId === binding!.correlationId);
      expect(evidence).toMatchObject({
        runId: binding!.runId, citizenId: binding!.citizenId, sessionId: binding!.sessionId,
      });
      correlations.add(binding!.correlationId);
      const forged = { ...decision, decisionBinding: binding, runId: "foreign", correlationId: "forged" };
      expect(runtimeDecisionBinding(forged)).toBeUndefined();
      expect(runtimeDecisionBinding(JSON.parse(JSON.stringify(forged)))).toBeUndefined();
      Object.assign(decision, { decisionBinding: { ...binding, citizenId: "foreign" }, correlationId: "forged" });
      expect(runtimeDecisionBinding(decision)).toBe(binding);
      expect(binding!.citizenId).toBe(assignment.citizenId);
    }
    expect(correlations.size).toBe(4);
  } finally {
    fixture.registry.closeAll();
  }
});
