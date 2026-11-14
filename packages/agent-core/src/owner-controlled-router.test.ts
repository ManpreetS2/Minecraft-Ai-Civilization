import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryCitizenSessionStore, createScriptedOpenAiFetch, createScriptedClaudeTransport, OFFLINE_2V2_ASSIGNMENTS, PaidRequestGate } from "@civ/cognition/routing";
import { loadConfig, ok } from "@civ/shared";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import { AgentManager, type AgentManagerHooks } from "./manager.js";
import { CivilizationStore } from "./store.js";
import { ownerControlledRouter } from "./owner-controlled-router.js";

const managers: AgentManager[] = [];
const stores: CivilizationStore[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop();
  for (const store of stores.splice(0)) if (store.isOpen()) store.close();
});
function options() {
  return {
    // Explicit Minecraft-valid test roster; legacy OFFLINE_2V2 display labels are not silently rebound.
    runId: "r14-offline", assignments: OFFLINE_2V2_ASSIGNMENTS.map(a => ({
      ...a, citizenName: ({ "gpt-a": "GPT_A", "gpt-b": "GPT_B", "claude-a": "Claude_A", "claude-b": "Claude_B" } as Record<string,string>)[a.citizenId]!,
    })),
    gate: PaidRequestGate.denyAll(), store: createInMemoryCitizenSessionStore(),
    fetchImpl: createScriptedOpenAiFetch(() => ({})).fetchImpl,
    claudeTransportFor: () => createScriptedClaudeTransport(() => ({})),
    experiment: { maxConcurrency: 4, maxRequestsPerRun: 20, spendAllowanceUsd: 1 },
    resolveSecret: vi.fn((ref: {env: string}) => `synthetic-${ref.env}`),
  };
}
describe("trusted owner runtime composition", () => {
  it("supplies the registry's exact citizen identities and run to the manager", () => {
    const o=options();const hooks=ownerControlledRouter(o);
    expect(hooks.ownerGate).toBe(o.gate);
    expect(hooks.cognitionRunId).toBe(o.runId);
    expect(hooks.roster).toEqual(o.assignments.map(a => ({id:a.citizenId,name:a.citizenName})));
  });
  it("rejects invalid or duplicate Minecraft names before resolving any secret", () => {
    for (const name of ["bad-name", "a", "x".repeat(17), "GPT_A"]) {
      const o=options();o.assignments[1]!.citizenName=name;
      expect(() => ownerControlledRouter(o)).toThrow(/identity/);
      expect(o.resolveSecret).not.toHaveBeenCalled();
    }
  });
  it("refuses a renamed persisted citizen on restart before resolving secrets", () => {
    const o=options();const hooks=ownerControlledRouter(o);hooks.cognitionRouter?.closeAll();
    const before=o.store.load("gpt-a");o.assignments[0]!.citizenName="Renamed_GPT";o.resolveSecret.mockClear();
    expect(() => ownerControlledRouter(o)).toThrow(/Persisted citizen name/);
    expect(o.resolveSecret).not.toHaveBeenCalled();expect(o.store.load("gpt-a")).toEqual(before);
  });
  it("refuses a divergent manager authority before constructing bodies", () => {
    const o=options();const hooks=ownerControlledRouter(o);const createBody=vi.fn();
    expect(() => new AgentManager(loadConfig({SIM_RUN_ID:o.runId}), undefined,
      {...hooks,ownerGate:PaidRequestGate.denyAll(),createBody})).toThrow(/same gate/);
    expect(createBody).not.toHaveBeenCalled();hooks.cognitionRouter?.closeAll();
  });
  it("rejects manager/registry run mismatch before body construction", () => {
    const o=options();const hooks=ownerControlledRouter(o);const createBody=vi.fn();
    expect(() => new AgentManager(loadConfig({SIM_RUN_ID:"foreign"}), undefined, {...hooks,createBody})).toThrow(/same explicit run ID/);
    expect(createBody).not.toHaveBeenCalled();hooks.cognitionRouter?.closeAll();
  });
  it("keeps the original gate, run and roster when caller hook/config objects mutate", async () => {
    const o=options();o.assignments=o.assignments.filter(a => a.citizenId === "gpt-a" || a.citizenId === "claude-a");
    const hooks=ownerControlledRouter(o);const config=loadConfig({DEMO_PROFILE:"none",SIM_RUN_ID:o.runId,LLM_ENABLED:"false"});
    const store=new CivilizationStore(":memory:");stores.push(store);const made: string[]=[];
    const managerHooks: AgentManagerHooks={...hooks,createBody: (bodyOptions) => {
      made.push(bodyOptions.username);
      return {connected:true,on:()=>undefined,connect:async()=>ok({},0),disconnect:async()=>undefined,isDeceased:()=>false} as unknown as MinecraftBody;
    }};
    const manager=new AgentManager(config,store,managerHooks);managers.push(manager);
    Object.assign(config,{SIM_RUN_ID:"foreign"});managerHooks.roster![0]!.name="Foreign_Name";managerHooks.ownerGate=PaidRequestGate.denyAll();
    await manager.start(undefined,{deferTicks:true});
    expect(made).toEqual(o.assignments.map(a=>a.citizenName));expect(store.getMeta("runId")).toBe(o.runId);
    await manager.stop();expect(o.gate.signal.aborted).toBe(true);expect(managerHooks.ownerGate.signal.aborted).toBe(false);
  });
  it("refuses a revoked runtime start before creating a body", async () => {
    const o=options();const hooks=ownerControlledRouter(o);const createBody=vi.fn();
    const store=new CivilizationStore(":memory:");stores.push(store);
    const manager=new AgentManager(loadConfig({DEMO_PROFILE:"none",SIM_RUN_ID:o.runId}),store,{...hooks,createBody});managers.push(manager);
    o.gate.revoke("owner stop before start");
    await expect(manager.start()).rejects.toThrow(/runtime start refused/);expect(createBody).not.toHaveBeenCalled();
  });
});
