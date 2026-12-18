/** Community-mode construction must not publish a citizen's project/site/shelter state into the shared settlement row. */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSHOP_CABIN_ID } from "@civ/minecraft-knowledge";
import { EventBus } from "@civ/shared";
import { createNavigationBackend, setNavigationBackend, type NavigationBackend } from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { communityPhysicalState } from "./community-physical-state.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));
const audit = { actor: "orchestrator-config" as const, reason: "construction scoping regression" };
const plan = {
  goal: "contribute_to_project", task: "build_structure", action: "buildStructure" as const,
  source: "planner" as const, reason: "scoping", priority: 1, item: WORKSHOP_CABIN_ID,
};

async function run(communities: boolean) {
  setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
  const store = new CivilizationStore(":memory:");
  if (communities) {
    store.upsertCommunity("north", "North", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
  }
  const harness = createProductionHarness({ inventory: [{ name: "oak_planks", count: 200 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }, { name: "crafting_table", count: 1 }] });
  harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
  harness.ctx.citizenId = "citizen_atlas";
  Object.assign(harness.ctx.bot, { entities: {} });
  const before = JSON.stringify(store.getSettlement());
  await executePlan(harness.ctx, plan, store, new EventBus());
  const after = JSON.stringify(store.getSettlement());
  const saved = communities ? communityPhysicalState(store).forCitizen("citizen_atlas").loadConstructionProject() : undefined;
  store.close();
  return { before, after, saved };
}

describe("executor construction community scoping", () => {
  it("refuses proposed project work even when a community project exists", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    store.upsertCommunity("north", "North", audit);
    store.upsertCommunity("south", "South", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_theo", audit);
    const harness = createProductionHarness({ inventory: [{ name: "oak_planks", count: 200 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }, { name: "crafting_table", count: 1 }] });
    harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
    harness.ctx.citizenId = "citizen_atlas";
    Object.assign(harness.ctx.bot, { entities: {} });
    const runtime = new SettlementRuntime();
    const proposed = { ...plan, source: "llm" as const };
    const denied = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(denied.success).toBe(false);
    if (!denied.success) expect(denied.code).toBe("UNSUPPORTED_ACTION");
    expect(communityPhysicalState(store).forCitizen("citizen_atlas").loadConstructionProject()).toBeUndefined();
    await executePlan(harness.ctx, plan, store, new EventBus(), runtime);
    const accepted = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(accepted.success).toBe(false);
    if (!accepted.success) expect(accepted.code).toBe("UNSUPPORTED_ACTION");
    harness.ctx.citizenId = "citizen_theo";
    const rival = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(rival.success).toBe(false);
    if (!rival.success) expect(rival.code).toBe("UNSUPPORTED_ACTION");
    store.removeCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_atlas", audit);
    harness.ctx.citizenId = "citizen_atlas";
    const moved = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(moved.success).toBe(false);
    if (!moved.success) expect(moved.code).toBe("UNSUPPORTED_ACTION");
    store.close();
  });
  it("restores a scoped construction project after reopening the store", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-project-restart-"));
    const path = join(dir, "state.sqlite");
    try {
      const before = new CivilizationStore(path);
      before.upsertCommunity("north", "North", audit);
      before.addCommunityMember("north", "citizen_atlas", audit);
      communityPhysicalState(before).forCitizen("citizen_atlas").saveConstructionProject('{"id":"project-a"}');
      before.close();
      const after = new CivilizationStore(path);
      expect(communityPhysicalState(after).forCitizen("citizen_atlas").loadConstructionProject()).toBe('{"id":"project-a"}');
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps persisted construction bound to the citizen and community after membership changes", () => {
    const store = new CivilizationStore(":memory:");
    store.upsertCommunity("north", "North", audit);
    store.upsertCommunity("south", "South", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_theo", audit);
    const physical = communityPhysicalState(store);
    const oldScope = physical.forCitizen("citizen_atlas");
    oldScope.saveConstructionProject('{"id":"north-project"}');
    expect(physical.forCitizen("citizen_theo").loadConstructionProject()).toBeUndefined();
    store.removeCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_atlas", audit);
    expect(() => oldScope.loadConstructionProject()).toThrow();
    expect(physical.forCitizen("citizen_atlas").loadConstructionProject()).toBeUndefined();
    store.removeCommunityMember("south", "citizen_atlas", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    expect(() => oldScope.saveConstructionProject('{"id":"stale"}')).toThrow();
    expect(physical.forCitizen("citizen_atlas").loadConstructionProject()).toBe('{"id":"north-project"}');
    store.close();
  });
  it("legacy single-settlement mode still persists the project (test sensitivity)", async () => {
    const r = await run(false);
    expect(r.after).not.toEqual(r.before);
  });
  it("community mode leaves the shared settlement row untouched", async () => {
    const r = await run(true);
    expect(r.after).toEqual(r.before);
    expect(r.saved).toBeDefined();
  });
});
