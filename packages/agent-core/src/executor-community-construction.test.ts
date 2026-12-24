/** Community-mode construction must not publish a citizen's project/site/shelter state into the shared settlement row. */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASIC_SHELTER_ID, WORKSHOP_CABIN_ID } from "@civ/minecraft-knowledge";
import { EventBus, loadConfig } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type MinecraftBody,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { completionMemoryForTask, executePlan } from "./executor.js";
import { communityPhysicalState } from "./community-physical-state.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { createBuildSession } from "@civ/skills";
import { getBlueprint } from "@civ/minecraft-knowledge";
import { selectConstructionSite } from "./construction-site-select.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";
import { planCitizen } from "./planner.js";
import { AgentManager } from "./manager.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));
const audit = { actor: "orchestrator-config" as const, reason: "construction scoping regression" };
const plan = {
  goal: "build_structure",
  task: "build_structure",
  action: "buildStructure" as const,
  source: "planner" as const,
  reason: "scoping",
  priority: 1,
  item: WORKSHOP_CABIN_ID,
};

async function run(communities: boolean) {
  setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
  const store = new CivilizationStore(":memory:");
  if (communities) {
    store.upsertCommunity("north", "North", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
  }
  const harness = createProductionHarness({
    inventory: [
      { name: "oak_planks", count: 200 },
      { name: "oak_door", count: 1 },
      { name: "chest", count: 1 },
      { name: "torch", count: 1 },
      { name: "crafting_table", count: 1 },
    ],
  });
  harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
  harness.ctx.citizenId = "citizen_atlas";
  Object.assign(harness.ctx.bot, { entities: {} });
  const before = JSON.stringify(store.getSettlement());
  await executePlan(harness.ctx, plan, store, new EventBus());
  const after = JSON.stringify(store.getSettlement());
  const saved = communities
    ? communityPhysicalState(store).forCitizen("citizen_atlas").loadConstructionProject()
    : undefined;
  store.close();
  return { before, after, saved };
}

describe("executor construction community scoping", () => {
  it("does not replace an existing active project with a shelter", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
      const original = JSON.stringify({
        type: "STRUCTURE_BUILD",
        status: "ACTIVE",
        blueprintId: WORKSHOP_CABIN_ID,
      });
      physical.saveConstructionProject(original);
      const harness = createProductionHarness();
      harness.ctx.citizenId = "citizen_atlas";
      const result = await executePlan(
        harness.ctx,
        {
          goal: "build_shelter",
          task: "build_shelter",
          action: "buildShelter",
          source: "planner",
          reason: "shelter",
          priority: 1,
        },
        store,
        new EventBus(),
      );
      expect(result.success).toBe(false);
      if (!result.success) expect(result.code).toBe("CLAIM_CONFLICT");
      expect(physical.loadConstructionProject()).toBe(original);
      expect(harness.placeRequests).toEqual([]);
    } finally {
      store.close();
    }
  });
  it("builds a private starter shelter without changing shared settlement or crediting unfinished work", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });
      const before = store.getSettlement();
      const result = await executePlan(
        harness.ctx,
        {
          goal: "build_shelter",
          task: "build_shelter",
          action: "buildShelter",
          source: "llm",
          reason: "shelter",
          priority: 1,
        },
        store,
        new EventBus(),
      );
      const saved = communityPhysicalState(store)
        .forCitizen("citizen_atlas")
        .loadConstructionProject();
      expect(saved).toBeDefined();
      expect(JSON.parse(saved!).blueprintId).toBe(BASIC_SHELTER_ID);
      expect(
        communityPhysicalState(store).forCitizen("citizen_theo").loadConstructionProject(),
      ).toBeUndefined();
      expect(store.getSettlement()).toEqual(before);
      expect(completionMemoryForTask("build_shelter", result)).not.toBe("Completed build_shelter");
    } finally {
      store.close();
    }
  });
  it("cancels construction before placement when membership changes", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      Object.assign(harness.ctx.bot, { entities: {} });
      let revoked = false;
      harness.ctx.bot.lookAt = async () => {
        revoked = store.removeCommunityMember("north", "citizen_atlas", audit);
      };
      const runtime = new SettlementRuntime();
      const task = {
        goal: "build_shelter",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner" as const,
        reason: "shelter",
        priority: 1,
      };
      for (let i = 0; i < 6 && !revoked; i++)
        await executePlan(harness.ctx, task, store, new EventBus(), runtime);
      expect(revoked).toBe(true);
      expect(harness.placeRequests).toEqual([]);
      expect(store.getCommunityDirectory().communityOf("citizen_atlas")).toBeUndefined();
    } finally {
      store.close();
    }
  });
  it("does not hide a citizen's own materials behind another community's shelter plan", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.upsertCommunity("south", "South", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("south", "citizen_theo", audit);
      const runtime = new SettlementRuntime();
      const events = new EventBus();
      const shelter = { ...plan, item: BASIC_SHELTER_ID };
      // Theo starts a shelter with nothing in hand, so only Theo's plan is waiting on materials.
      const theo = createProductionHarness();
      theo.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      theo.ctx.citizenId = "citizen_theo";
      Object.assign(theo.ctx.bot, { entities: {} });
      await executePlan(theo.ctx, shelter, store, events, runtime);
      // Atlas carries exactly what their own shelter needs.
      const atlas = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 42 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      atlas.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      atlas.ctx.citizenId = "citizen_atlas";
      Object.assign(atlas.ctx.bot, { entities: {} });
      const result = await executePlan(atlas.ctx, shelter, store, events, runtime);
      expect(result.success).toBe(true);
      expect(atlas.placeRequests).toHaveLength(1);
    } finally {
      store.close();
    }
  });
  it("moves an unstarted shelter off a site that became blocked", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });
      const site = { x: 110, y: 70, z: 110 };
      harness.setBlock({ x: 111, y: 70, z: 111 }, "crafting_table");
      const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
      physical.saveConstructionProject(
        JSON.stringify({
          id: "blocked-site",
          type: "STARTER_SHELTER",
          ownerCitizenId: "citizen_atlas",
          status: "BUILDING",
          blueprintId: BASIC_SHELTER_ID,
          facing: "south",
          site,
          requiredResources: {},
          session: createBuildSession({ blueprintId: BASIC_SHELTER_ID, origin: site }),
        }),
      );
      const shelter = { ...plan, item: BASIC_SHELTER_ID };
      const runtime = new SettlementRuntime();
      const first = await executePlan(harness.ctx, shelter, store, new EventBus(), runtime);
      expect(first.success).toBe(false);
      await executePlan(harness.ctx, shelter, store, new EventBus(), runtime);
      expect(harness.placeRequests).toHaveLength(1);
      expect(JSON.parse(physical.loadConstructionProject()!).site).not.toEqual(site);
      expect(harness.getBlock({ x: 111, y: 70, z: 111 })).toBe("crafting_table");
    } finally {
      store.close();
    }
  });
  it("keeps two citizens' shelters off each other's ground, also after a restart", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.addCommunityMember("north", "citizen_maya", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 2 },
          { name: "chest", count: 2 },
          { name: "torch", count: 2 },
          { name: "crafting_table", count: 2 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 40, 40, 70);
      Object.assign(harness.ctx.bot, { entities: {} });
      const shelter = { ...plan, item: BASIC_SHELTER_ID };
      const build = async (citizenId: string, runtime: SettlementRuntime) => {
        harness.ctx.citizenId = citizenId;
        await executePlan(harness.ctx, shelter, store, new EventBus(), runtime);
        const saved = communityPhysicalState(store).forCitizen(citizenId).loadConstructionProject();
        return (JSON.parse(saved!) as { site: { x: number; y: number; z: number } }).site;
      };
      const before = new SettlementRuntime();
      const atlas = await build("citizen_atlas", before);
      // Claims are kept in memory only: Atlas goes on building after a restart, and only then does Maya start.
      const after = new SettlementRuntime();
      expect(await build("citizen_atlas", after)).toEqual(atlas);
      for (const runtime of [before, after]) {
        const maya = selectConstructionSite({
          blueprint: getBlueprint(BASIC_SHELTER_ID)!,
          from: { x: 100, y: 70, z: 100 },
          citizenId: "citizen_maya",
          runtime,
          getBlock: harness.getBlock,
        });
        expect(maya.ok).toBe(true);
        const site = maya.ok ? maya.site.origin : atlas;
        const { width, depth } = getBlueprint(BASIC_SHELTER_ID)!.footprint;
        expect(
          Math.abs(site.x - atlas.x) > width || Math.abs(site.z - atlas.z) > depth,
          `Maya at ${site.x},${site.z}, Atlas at ${atlas.x},${atlas.z}`,
        ).toBe(true);
      }
    } finally {
      store.close();
    }
  });
  it.each([
    ["out of sight of it", 300, false],
    ["further from it than one placing walk", 90, true],
  ])("walks back to its unfinished shelter from %s", async (_where, x, loaded) => {
    const store = new CivilizationStore(":memory:");
    const harness = createProductionHarness({
      inventory: [
        { name: "oak_planks", count: 200 },
        { name: "oak_door", count: 1 },
        { name: "chest", count: 1 },
        { name: "torch", count: 1 },
        { name: "crafting_table", count: 1 },
      ],
    });
    harness.seedPad({ x: 100, y: 70, z: 100 }, 40, 40, 70);
    let at = { x: 100, y: 70, z: 100 };
    const blockAt = harness.ctx.bot.blockAt.bind(harness.ctx.bot);
    Object.assign(harness.ctx.bot, {
      entities: {},
      blockAt: (cell: { x: number }) =>
        loaded || Math.abs(cell.x - at.x) <= 100 ? blockAt(cell as never) : null,
    });
    Object.assign(harness.ctx.body, { position: () => at });
    const nav = stubNavOk();
    // Fifty blocks nearer with every walk, then out of time.
    const walk = async (_bot: unknown, target: { x: number; y: number; z: number }) => {
      const far = Math.abs(target.x - at.x) > 50;
      at = far ? { ...at, x: at.x + 50 * Math.sign(target.x - at.x) } : { ...target };
      return far
        ? { success: false, code: "TIMEOUT", error: "out of time", durationMs: 1, retryable: true }
        : { success: true, data: { position: at, distance: 1 }, durationMs: 1 };
    };
    setNavigationBackend({
      ...nav,
      navigateNear: walk,
      navigateToPlaceBlock: walk,
    } as unknown as NavigationBackend);
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      harness.ctx.citizenId = "citizen_atlas";
      const runtime = new SettlementRuntime();
      const step = () =>
        executePlan(
          harness.ctx,
          { ...plan, item: BASIC_SHELTER_ID },
          store,
          new EventBus(),
          runtime,
        );
      expect((await step()).success).toBe(true);
      expect(harness.placeRequests).toHaveLength(1);
      at = { ...at, x: 100 + x };
      for (let i = 0; i < 6 && harness.placeRequests.length === 1; i++)
        expect(await step()).toMatchObject({ success: true });
      expect(harness.placeRequests).toHaveLength(2);
    } finally {
      store.close();
    }
  });
  it("does not keep choosing a site that site clearing refuses", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 40, 40, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });
      // The site the selector prefers, with a trunk left standing in it.
      const preferred = selectConstructionSite({
        blueprint: getBlueprint(BASIC_SHELTER_ID)!,
        from: { x: 100, y: 70, z: 100 },
        citizenId: "citizen_atlas",
        runtime: new SettlementRuntime(),
        getBlock: harness.getBlock,
      });
      expect(preferred.ok).toBe(true);
      const site = preferred.ok ? preferred.site.origin : { x: 0, y: 0, z: 0 };
      harness.setBlock({ x: site.x + 1, y: site.y + 2, z: site.z + 1 }, "oak_log");
      const shelter = { ...plan, item: BASIC_SHELTER_ID };
      const runtime = new SettlementRuntime();
      for (let i = 0; i < 2; i++)
        await executePlan(harness.ctx, shelter, store, new EventBus(), runtime);
      expect(harness.placeRequests.length).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });
  it("requires an assigned active project and refuses rival or stale membership", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    store.upsertCommunity("north", "North", audit);
    store.upsertCommunity("south", "South", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_theo", audit);
    const harness = createProductionHarness({
      inventory: [
        { name: "oak_planks", count: 200 },
        { name: "oak_door", count: 1 },
        { name: "chest", count: 1 },
        { name: "torch", count: 1 },
        { name: "crafting_table", count: 1 },
      ],
    });
    harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
    harness.ctx.citizenId = "citizen_atlas";
    Object.assign(harness.ctx.bot, { entities: {} });
    const runtime = new SettlementRuntime();
    const proposed = planCitizen({
      citizenId: "citizen_atlas",
      observation: {
        username: "Atlas",
        connected: true,
        spawned: true,
        health: 20,
        food: 20,
        inventory: [
          { name: "wooden_pickaxe", count: 1 },
          { name: "oak_log", count: 32 },
        ],
        players: [],
        nearby: [],
      },
      settlement: { ...store.getSettlement(), shelterComplete: true, needs: [] },
      assignedNeeds: [],
      home: {
        homeId: "home_h7",
        bed: { x: -1089, y: 68, z: 817 },
        origin: { x: -1089, y: 68, z: 817 },
        status: "active",
      },
      llmGoal: "contribute_to_project",
      llmReason: "Help with the workshop",
    });
    expect(proposed.action).toBe("buildStructure");
    const denied = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(denied.success).toBe(false);
    if (!denied.success) expect(denied.code).toBe("ACCESS_DENIED");
    expect(harness.placeRequests).toEqual([]);
    expect(
      communityPhysicalState(store).forCitizen("citizen_atlas").loadConstructionProject(),
    ).toBeUndefined();
    await executePlan(harness.ctx, plan, store, new EventBus(), runtime);
    const beforeContribution = harness.placeRequests.length;
    const accepted = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(accepted.success).toBe(true);
    expect(harness.placeRequests.length).toBeGreaterThan(beforeContribution);
    const afterContribution = harness.placeRequests.length;
    harness.ctx.citizenId = "citizen_theo";
    const rival = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(rival.success).toBe(false);
    if (!rival.success) expect(rival.code).toBe("ACCESS_DENIED");
    store.removeCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_atlas", audit);
    harness.ctx.citizenId = "citizen_atlas";
    const moved = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
    expect(moved.success).toBe(false);
    if (!moved.success) expect(moved.code).toBe("ACCESS_DENIED");
    expect(harness.placeRequests).toHaveLength(afterContribution);
    store.close();
  });
  it.each(["membership", "shutdown"] as const)(
    "stops a contribution before placement on %s",
    async (cause) => {
      setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
      const store = new CivilizationStore(":memory:");
      try {
        store.upsertCommunity("north", "North", audit);
        store.addCommunityMember("north", "citizen_atlas", audit);
        const harness = createProductionHarness({
          inventory: [
            { name: "oak_planks", count: 200 },
            { name: "oak_door", count: 1 },
            { name: "chest", count: 1 },
            { name: "torch", count: 1 },
            { name: "crafting_table", count: 1 },
          ],
        });
        harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
        Object.assign(harness.ctx.bot, { entities: {} });
        harness.ctx.citizenId = "citizen_atlas";
        const runtime = new SettlementRuntime();
        await executePlan(harness.ctx, plan, store, new EventBus(), runtime);
        expect(
          communityPhysicalState(store).forCitizen("citizen_atlas").loadConstructionProject(),
        ).toBeDefined();
        const placedBeforeCancellation = harness.placeRequests.length;
        const abort = new AbortController();
        harness.ctx.signal = abort.signal;
        let stopped = false;
        harness.ctx.bot.lookAt = async () => {
          stopped = true;
          if (cause === "membership") store.removeCommunityMember("north", "citizen_atlas", audit);
          else abort.abort();
        };
        const proposed = {
          ...plan,
          goal: "contribute_to_project",
          task: "contribute_to_project",
          source: "llm" as const,
        };
        for (let i = 0; i < 6 && !stopped; i++)
          await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
        expect(stopped).toBe(true);
        expect(harness.placeRequests).toHaveLength(placedBeforeCancellation);
      } finally {
        store.close();
      }
    },
  );
  it("refuses contribution without community membership regardless of plan origin", async () => {
    const store = new CivilizationStore(":memory:");
    try {
      const harness = createProductionHarness();
      harness.ctx.citizenId = "citizen_atlas";
      for (const source of ["planner", "llm"] as const) {
        const result = await executePlan(
          harness.ctx,
          { ...plan, goal: "contribute_to_project", task: "contribute_to_project", source },
          store,
          new EventBus(),
        );
        expect(result.success).toBe(false);
        if (!result.success) expect(result.code).toBe("ACCESS_DENIED");
      }
      expect(harness.placeRequests).toEqual([]);
    } finally {
      store.close();
    }
  });
  it("drains an in-flight contribution during manager shutdown without another placement", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    const manager = new AgentManager(loadConfig({ LLM_ENABLED: "false" }), store);
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      store.upsertCitizen({
        id: "citizen_atlas",
        name: "Atlas",
        minecraftUsername: "Atlas",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "online",
      });
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      Object.assign(harness.ctx.bot, { entities: {} });
      harness.ctx.citizenId = "citizen_atlas";
      const runtime = new SettlementRuntime();
      await executePlan(harness.ctx, plan, store, new EventBus(), runtime);
      const placedBeforeShutdown = harness.placeRequests.length;
      const abort = new AbortController();
      harness.ctx.signal = abort.signal;
      const body = {
        isDeceased: () => false,
        disconnect: async () => undefined,
      } as unknown as MinecraftBody;
      manager["citizens"].set("citizen_atlas", {
        record: store.getCitizen("citizen_atlas")!,
        body,
        busy: true,
        abort,
        lastLlmAt: 0,
        lastChatAt: 0,
      });
      let shutdown: Promise<void> | undefined;
      harness.ctx.bot.lookAt = async () => {
        shutdown ??= manager.stop();
      };
      const proposed = {
        ...plan,
        goal: "contribute_to_project",
        task: "contribute_to_project",
        source: "llm" as const,
      };
      for (let i = 0; i < 6 && !shutdown; i++) {
        const operation = executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
        manager["ops"].track(operation);
        await operation;
      }
      expect(shutdown).toBeDefined();
      await shutdown;
      expect(manager.shutdownReport()?.clean).toBe(true);
      expect(manager.shutdownReport()?.drain.attempted).toBeGreaterThan(0);
      expect(harness.placeRequests).toHaveLength(placedBeforeShutdown);
    } finally {
      await manager.stop();
    }
  });
  it("refuses cancelled, finished, malformed or differently owned projects without dispatching placement", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      store.upsertCommunity("north", "North", audit);
      store.addCommunityMember("north", "citizen_atlas", audit);
      const harness = createProductionHarness({
        inventory: [
          { name: "oak_planks", count: 200 },
          { name: "oak_door", count: 1 },
          { name: "chest", count: 1 },
          { name: "torch", count: 1 },
          { name: "crafting_table", count: 1 },
        ],
      });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      Object.assign(harness.ctx.bot, { entities: {} });
      harness.ctx.citizenId = "citizen_atlas";
      const runtime = new SettlementRuntime();
      await executePlan(harness.ctx, plan, store, new EventBus(), runtime);
      const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
      const original = JSON.parse(physical.loadConstructionProject()!) as Record<string, unknown>;
      const before = harness.placeRequests.length;
      const proposed = {
        ...plan,
        goal: "contribute_to_project",
        task: "contribute_to_project",
        source: "llm" as const,
      };
      for (const change of [
        { cancelled: true },
        { status: "COMPLETED" },
        { status: "FAILED" },
        { status: "unexpected" },
        { ownerCitizenId: "citizen_theo" },
        { site: undefined },
        { site: { x: "bad", y: 70, z: 100 } },
        { blueprintId: "" },
      ]) {
        physical.saveConstructionProject(JSON.stringify({ ...original, ...change }));
        const result = await executePlan(harness.ctx, proposed, store, new EventBus(), runtime);
        expect(result.success).toBe(false);
        if (!result.success) expect(result.code).toBe("ACCESS_DENIED");
        expect(harness.placeRequests).toHaveLength(before);
      }
    } finally {
      store.close();
    }
  });
  it("restores a scoped construction project after reopening the store", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-project-restart-"));
    const path = join(dir, "state.sqlite");
    try {
      const before = new CivilizationStore(path);
      before.upsertCommunity("north", "North", audit);
      before.addCommunityMember("north", "citizen_atlas", audit);
      communityPhysicalState(before)
        .forCitizen("citizen_atlas")
        .saveConstructionProject('{"id":"project-a"}');
      before.close();
      const after = new CivilizationStore(path);
      expect(
        communityPhysicalState(after).forCitizen("citizen_atlas").loadConstructionProject(),
      ).toBe('{"id":"project-a"}');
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
    expect(physical.forCitizen("citizen_atlas").loadConstructionProject()).toBe(
      '{"id":"north-project"}',
    );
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
