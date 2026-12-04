/**
 * Empty-start autonomous food-acquisition regressions (offline only).
 * Fake bodies / disposable SQLite. No Paper, no paid models, no Manager edits.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, fail, type BodyObservation, type SettlementState } from "@civ/shared";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { eatFood } from "@civ/skills";
import { executePlan } from "./executor.js";
import {
  isAllowlistedExecutorAction,
  isInternalPlannerActionName,
  INTERNAL_PLANNER_ACTIONS,
} from "./goal-dispatch.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { shouldBackoffFoodSearch } from "./failure-backoff.js";

const evidenceDir = join(process.cwd(), "qa/empty-start-food-survival/evidence");
mkdirSync(evidenceDir, { recursive: true });

const tmpDirs: string[] = [];
const openStores: CivilizationStore[] = [];

afterAll(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

function trackStore(store: CivilizationStore): CivilizationStore {
  openStores.push(store);
  return store;
}

function newStore(): CivilizationStore {
  const dir = mkdtempSync(join(tmpdir(), "empty-food-"));
  tmpDirs.push(dir);
  const store = trackStore(new CivilizationStore(join(dir, "civ.sqlite")));
  store.upsertCitizen({
    id: "citizen_atlas",
    name: "Atlas",
    minecraftUsername: "Atlas",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "online",
  });
  return store;
}

const emptySettlement = (): SettlementState => ({
  id: "settlement_first",
  name: "First Settlement",
  food: 0,
  wood: 0,
  stone: 0,
  beds: 0,
  housingCapacity: 0,
  tools: 0,
  shelterComplete: false,
  needs: ["NEED_FOOD"],
});

const obs = (over: Partial<BodyObservation> = {}): BodyObservation => ({
  username: "Atlas",
  connected: true,
  spawned: true,
  health: 20,
  food: 20,
  inventory: [],
  players: [],
  nearby: [],
  ...over,
});

function plannerPlan(action: string, over: Partial<PlannedTask> = {}): PlannedTask {
  return {
    goal: "survive",
    task: over.task ?? action,
    action,
    source: "planner",
    reason: over.reason ?? "empty-start food test",
    priority: 0.9,
    ...over,
  };
}

describe("empty-start food survival wiring", () => {
  beforeEach(() => {
    // Document prior RED state once for the audit trail.
    writeFileSync(
      join(evidenceDir, "red-before.json"),
      `${JSON.stringify(
        {
          sourceSha: "de8af2ed0d1d36b21fd154d0efa091459b0c8d73",
          note: "At frozen tip: huntAnimal/smeltItem were not in EXECUTOR_ACTIONS (UNSUPPORTED_ACTION); fishShore without authorized chest returned ACCESS_DENIED.",
          defects: [
            "fishShore required authorizedWorkStorage",
            "gatherFood fishing returned ACCESS_DENIED without chest",
            "huntAnimal not allowlisted / not in executor switch",
            "smeltItem not allowlisted / not in executor switch",
          ],
        },
        null,
        2,
      )}\n`,
    );
  });

  it("allowlists huntAnimal and smeltItem as internal planner executor actions", () => {
    expect(isAllowlistedExecutorAction("huntAnimal")).toBe(true);
    expect(isAllowlistedExecutorAction("smeltItem")).toBe(true);
    expect(isInternalPlannerActionName("hunt_animal")).toBe(true);
    expect(isInternalPlannerActionName("smelt_item")).toBe(true);
    expect(INTERNAL_PLANNER_ACTIONS.hunt_animal.action).toBe("huntAnimal");
    expect(INTERNAL_PLANNER_ACTIONS.smelt_item.action).toBe("smeltItem");
  });

  it("1. empty inventory → legitimate food acquisition via berries (no gifted supplies)", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
    });
    world.blocks.set("3,64,3", "sweet_berry_bush");
    fx.bot.food = 6;
    expect(fx.totalItems()).toBe(0);
    setNavigationBackend(fx.nav);
    fx.ctx.citizenId = "citizen_atlas";
    const store = newStore();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("gatherFood", { task: "acquire_food", goal: "survive" }),
      store,
      new EventBus(),
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(fx.count("sweet_berries")).toBeGreaterThan(0);
    expect(result.data).toMatchObject({ acquired: true });
  });

  it("2. available edible food → eatFood → observed hunger improvement", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "bread", count: 2 }],
    });
    fx.bot.food = 8;
    fx.ctx.citizenId = "citizen_atlas";
    const before = fx.bot.food;
    const result = await eatFood(fx.ctx);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.data.food).toBeGreaterThan(before);
    expect(fx.count("bread")).toBe(1);
  });

  it("3. hunting without a valid target → truthful ENTITY_NOT_FOUND refusal", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.body.nearbyEntities = () => [];
    setNavigationBackend(fx.nav);
    const store = newStore();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("huntAnimal", { task: "hunt_animal", item: "cow" }),
      store,
      new EventBus(),
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected refusal");
    expect(result.code).toBe("ENTITY_NOT_FOUND");
    expect(fx.totalItems()).toBe(0);
  });

  it("4. cooking without fuel → truthful MISSING_FUEL refusal", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "beef", count: 1 }],
    });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("smeltItem", { task: "smelt_item", item: "beef" }),
      store,
      new EventBus(),
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected fuel refusal");
    expect(result.code).toBe("MISSING_FUEL");
    expect(fx.count("cooked_beef")).toBe(0);
    expect(fx.count("beef")).toBe(1);
  });

  it("5. no authorized chest → fishShore no longer ACCESS_DENIED; no storage invented", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "fishing_rod", count: 1 }],
    });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    expect(store.getCitizenHome("citizen_atlas")).toBeUndefined();

    const result = await executePlan(
      fx.ctx,
      plannerPlan("fishShore", {
        task: "fish_shore",
        target: { x: 1, y: 63, z: 0 },
      }),
      store,
      new EventBus(),
    );
    // Prior tip refused with ACCESS_DENIED (authorized chest). Empty-start may still
    // fail honestly (no shore / no bite) but must not require privileged chest access.
    expect(result.success).toBe(false);
    if (result.success) throw new Error("fixture has no real shore bite");
    expect(result.code).not.toBe("ACCESS_DENIED");
    expect(String(result.error ?? "")).not.toMatch(/authorized chest/i);
    expect(store.getSettlement().storageContents ?? {}).toEqual({});
    expect(fx.count("cod")).toBe(0); // no fabricated catch
  });

  it("6. cancellation during food acquisition → no late success / mutation claim", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
    });
    fx.ctx.citizenId = "citizen_atlas";
    world.blocks.set("3,64,3", "sweet_berry_bush");
    const controller = new AbortController();
    fx.ctx.signal = controller.signal;
    controller.abort();
    setNavigationBackend(fx.nav);
    const store = newStore();
    const before = fx.totalItems();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("gatherFood", { task: "acquire_food" }),
      store,
      new EventBus(),
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error("cancelled gather must not succeed");
    expect(["CANCELLED", "INTERRUPTED", "BLOCK_NOT_FOUND", "FOOD_NOT_FOUND", "FOOD_NOT_ACQUIRED"]).toContain(
      result.code,
    );
    // Aborted before work: inventory must not gain fabricated food.
    expect(fx.totalItems()).toBe(before);
  });

  it("7a. gatherFood must not attack prey when collectHuntDrop is missing (same gate as huntAnimal)", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    const attacks: number[] = [];
    Object.assign(fx.ctx.body, {
      nearbyEntities: () => [
        { id: 42, name: "cow", type: "mob", hostile: false, position: { x: 2, y: 64, z: 2 }, distance: 2 },
      ],
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    });
    fx.bot.entities["42"] = {
      id: 42,
      name: "cow",
      type: "mob",
      position: {
        x: 2,
        y: 64,
        z: 2,
        offset: (dx: number, dy: number, dz: number) => ({ x: 2 + dx, y: 64 + dy, z: 2 + dz }),
      },
    };
    (fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => {
      attacks.push(e.id);
      delete fx.bot.entities["42"];
    };
    setNavigationBackend(fx.nav);
    const store = newStore();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("gatherFood", { task: "acquire_food" }),
      store,
      new EventBus(),
    );
    expect(attacks).toEqual([]);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("gatherFood must not credit hunt without capability");
    expect(result.code).toBe("COMMAND_UNAVAILABLE");
    expect((result as { retryable?: boolean }).retryable).toBe(false);
    expect(fx.count("beef")).toBe(0);
    expect(fx.bot.entities["42"]).toBeDefined();
  });

  it("7. death/reconnect signal during hunt → no fabricated completion", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    const controller = new AbortController();
    fx.ctx.signal = controller.signal;
    Object.assign(fx.ctx.body, {
      nearbyEntities: () => [
        {
          id: 42,
          name: "cow",
          type: "mob",
          hostile: false,
          position: { x: 2, y: 64, z: 2 },
          distance: 2,
        },
      ],
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    });
    // Entity present in bot.entities so huntAnimal starts, then abort mid-loop.
    fx.bot.entities["42"] = {
      id: 42,
      name: "cow",
      type: "mob",
      position: {
        x: 2,
        y: 64,
        z: 2,
        offset: (dx: number, dy: number, dz: number) => ({ x: 2 + dx, y: 64 + dy, z: 2 + dz }),
      },
    };
    setNavigationBackend(fx.nav);
    const store = newStore();
    controller.abort();
    const result = await executePlan(
      fx.ctx,
      plannerPlan("huntAnimal", { task: "hunt_animal", item: "cow" }),
      store,
      new EventBus(),
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error("aborted hunt must not complete");
    expect(["CANCELLED", "INTERRUPTED", "ENTITY_NOT_FOUND", "ENTITY_ESCAPED", "FOOD_NOT_ACQUIRED", "COMMAND_UNAVAILABLE"]).toContain(
      result.code,
    );
    expect(fx.count("beef")).toBe(0);
  });

  it("8. repeated inaccessible food → bounded backoff rather than infinite gatherFood", () => {
    const last = {
      task: "acquire_food",
      action: "gatherFood",
      success: false as const,
      code: "FOOD_NOT_FOUND",
      streak: 3,
    };
    expect(shouldBackoffFoodSearch(last)).toBe(true);
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({ food: 6, inventory: [] }),
      settlement: emptySettlement(),
      assignedNeeds: [],
      lastOutcome: last,
    });
    expect(planned.action).toBe("observeNearby");
    expect(planned.reason).toMatch(/exhausted/i);
  });

  it("planner selects huntAnimal (not gatherFood) when animals appear after backoff", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 6,
        inventory: [],
        nearby: [{ id: 1, name: "pig", type: "mob", hostile: false, position: { x: 1, y: 64, z: 1 }, distance: 3 }],
      }),
      settlement: emptySettlement(),
      assignedNeeds: [],
      lastOutcome: {
        task: "acquire_food",
        action: "gatherFood",
        success: false,
        code: "FOOD_NOT_FOUND",
        streak: 3,
      },
    });
    expect(planned.action).toBe("huntAnimal");
    expect(planned.item).toBe("pig");
  });

  it("planner selects smeltItem only when raw food, accepted fuel, and a known furnace exist", () => {
    const withoutFurnace = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 10,
        inventory: [
          { name: "beef", count: 1 },
          { name: "coal", count: 1 },
        ],
      }),
      settlement: emptySettlement(),
      assignedNeeds: [],
    });
    expect(withoutFurnace.action).not.toBe("smeltItem");

    const settlement = emptySettlement();
    settlement.workstations = {
      craftingTables: [],
      chests: [],
      furnaces: [{ x: 3, y: 64, z: 3 }],
    };
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 10,
        inventory: [
          { name: "beef", count: 1 },
          { name: "coal", count: 1 },
        ],
      }),
      settlement,
      assignedNeeds: [],
    });
    expect(planned.action).toBe("smeltItem");
    expect(planned.item).toBe("beef");
    expect(planned.target).toEqual({ x: 3, y: 64, z: 3 });
  });

  it("llm cannot silently execute huntAnimal via cognition map (internal only)", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    const result = await executePlan(
      fx.ctx,
      {
        goal: "hunt_animal",
        task: "hunt_animal",
        action: "huntAnimal",
        source: "llm",
        reason: "model invented hunt",
        priority: 0.9,
        item: "cow",
      },
      store,
      new EventBus(),
    );
    // Model-originated plans are rewritten fail-closed to deferCapability / unsupported.
    expect(result.success).toBe(false);
  });
});

describe("empty-start food survival — refusal honesty helpers", () => {
  it("does not treat ACCESS_DENIED fishing as success", () => {
    const denied = fail(
      "ACCESS_DENIED",
      "BLOCKED: no authorized chest",
      0,
      false,
    );
    expect(denied.success).toBe(false);
    expect(denied.code).toBe("ACCESS_DENIED");
  });
});
