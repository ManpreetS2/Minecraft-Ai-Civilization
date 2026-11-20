/**
 * V1 autonomous shelter progress — offline, no gifted finished buildings or free stock.
 * Trees/terrain are observable; materials must move through mineBlock / obtainItem / buildShelter.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, type BodyObservation, type SettlementState } from "@civ/shared";
import { BASIC_SHELTER_ID } from "@civ/minecraft-knowledge";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { executePlan } from "./executor.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { cellClaimKey } from "./claims.js";

const evidenceDir = join(process.cwd(), "qa/v1-autonomous-shelter/evidence");
mkdirSync(evidenceDir, { recursive: true });

const tmpDirs: string[] = [];
const openStores: CivilizationStore[] = [];

afterAll(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
});

function newStore(citizenId = "citizen_atlas", username = "Atlas"): CivilizationStore {
  const dir = mkdtempSync(join(tmpdir(), "auto-shelter-"));
  tmpDirs.push(dir);
  const store = new CivilizationStore(join(dir, "civ.sqlite"));
  openStores.push(store);
  store.upsertCitizen({
    id: citizenId,
    name: username,
    minecraftUsername: username,
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "online",
  });
  return store;
}

function emptySettlement(over: Partial<SettlementState> = {}): SettlementState {
  return {
    id: "settlement_first",
    name: "First Settlement",
    food: 0,
    wood: 0,
    stone: 0,
    beds: 0,
    housingCapacity: 0,
    tools: 0,
    shelterComplete: false,
    needs: ["NEED_HOUSING"],
    ...over,
  };
}

function obsFrom(
  fx: ReturnType<typeof createMineflayerCraftFixture>,
  over: Partial<BodyObservation> = {},
): BodyObservation {
  const position = fx.ctx.body.position() ?? { x: 0.5, y: 64, z: 0.5 };
  return {
    username: "Atlas",
    connected: true,
    spawned: true,
    health: 20,
    food: 18,
    position,
    inventory: fx.bot.inventory.items().map((item) => ({ name: item.name, count: item.count })),
    players: [],
    nearby: [],
    ...over,
  };
}

function manyTrees(): Array<{ x: number; z: number; height: number }> {
  const trees: Array<{ x: number; z: number; height: number }> = [];
  for (let i = 0; i < 10; i += 1) {
    trees.push({ x: 4 + (i % 5) * 2, z: 4 + Math.floor(i / 5) * 3, height: 4 });
  }
  return trees;
}

function seedClearPad(world: Map<string, string>, origin = { x: 2, y: 64, z: 2 }, w = 10, d = 10): void {
  for (let dx = -1; dx < w + 1; dx += 1) {
    for (let dz = -1; dz < d + 1; dz += 1) {
      world.set(`${origin.x + dx},63,${origin.z + dz}`, "grass_block");
      for (let dy = 0; dy <= 4; dy += 1) {
        const key = `${origin.x + dx},${origin.y + dy},${origin.z + dz}`;
        if (!world.get(key)?.endsWith("_log")) world.set(key, "air");
      }
    }
  }
}

async function tickShelter(
  fx: ReturnType<typeof createMineflayerCraftFixture>,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  events = new EventBus(),
): Promise<{ plan: PlannedTask; result: Awaited<ReturnType<typeof executePlan>> }> {
  const settlement = store.getSettlement();
  const plan = planCitizen({
    citizenId: fx.ctx.citizenId ?? "citizen_atlas",
    observation: obsFrom(fx),
    settlement: {
      ...settlement,
      needs: settlement.needs?.length ? settlement.needs : ["NEED_HOUSING"],
      shelterComplete: settlement.shelterComplete,
      wood: settlement.wood,
    },
    assignedNeeds: ["NEED_HOUSING"],
  });
  const result = await executePlan(fx.ctx, plan, store, events, runtime);
  return { plan, result };
}

describe("planner recognizes shelter need and personal wood", () => {
  it("selects buildShelter when NEED_HOUSING is assigned and shelter is incomplete", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obsFrom(
        createMineflayerCraftFixture({
          inventory: [
            { name: "oak_log", count: 4 },
            { name: "wooden_pickaxe", count: 1 },
          ],
        }),
      ),
      settlement: emptySettlement(),
      assignedNeeds: ["NEED_HOUSING"],
    });
    expect(planned.action).toBe("buildShelter");
    expect(planned.reason).toMatch(/shelter/i);
  });

  it("selects buildShelter from carried wood alone (no settlement.wood stockpile)", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obsFrom(
        createMineflayerCraftFixture({
          inventory: [
            { name: "oak_planks", count: 16 },
            { name: "wooden_pickaxe", count: 1 },
          ],
        }),
      ),
      settlement: emptySettlement({ wood: 0, needs: [] }),
      assignedNeeds: [],
    });
    expect(planned.action).toBe("buildShelter");
    expect(planned.reason).toMatch(/carried wood/i);
  });

  it("gathers wood first from empty inventory instead of fabricating a finished shelter", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obsFrom(createMineflayerCraftFixture({ inventory: [] })),
      settlement: emptySettlement({ wood: 0 }),
      assignedNeeds: ["NEED_HOUSING"],
    });
    expect(planned.action).toBe("mineBlock");
    expect(planned.task).toBe("gather_wood");
  });
});

describe("autonomous shelter progress (offline pipeline)", () => {
  it("empty inventory + observable trees → gather/craft through pipeline → verified placements", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: manyTrees(),
      inventory: [],
    });
    seedClearPad(world.blocks);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 20_000;
    expect(fx.totalItems()).toBe(0);
    setNavigationBackend(fx.nav);

    const store = newStore();
    const runtime = new SettlementRuntime();
    const events = new EventBus();
    const trace: Array<{ action: string; success: boolean; code?: string; placed?: number }> = [];

    let placed = 0;
    for (let i = 0; i < 80; i += 1) {
      const { plan, result } = await tickShelter(fx, store, runtime, events);
      placed = runtime.project?.placed ?? 0;
      trace.push({
        action: plan.action,
        success: result.success,
        code: result.success ? undefined : result.code,
        placed,
      });
      if (placed > 0) break;
      if (!result.success && result.code === "SITE_UNSUITABLE") break;
    }

    writeFileSync(
      join(evidenceDir, "empty-start-progress.json"),
      `${JSON.stringify(
        {
          placed,
          digs: fx.stats.digs.filter((name) => name.endsWith("_log")).length,
          crafts: fx.stats.craftCalls,
          worldPlacements: fx.stats.placed.length,
          inventory: Object.fromEntries(
            fx.bot.inventory.items().map((item) => [item.name, item.count]),
          ),
          project: runtime.project
            ? {
                blueprintId: runtime.project.blueprintId,
                status: runtime.project.status,
                stage: runtime.project.stage,
                placed: runtime.project.placed,
                site: runtime.project.site,
              }
            : null,
          shelterComplete: store.getSettlement().shelterComplete,
          trace: trace.slice(0, 40),
        },
        null,
        2,
      )}\n`,
    );

    expect(fx.stats.digs.some((name) => name.endsWith("_log")), "must dig real logs").toBe(true);
    expect(fx.stats.craftCalls.length, "must craft through recipes").toBeGreaterThan(0);
    expect(placed, "must place at least one verified blueprint block").toBeGreaterThan(0);
    expect(fx.stats.placed.length).toBeGreaterThan(0);
    expect(runtime.project?.blueprintId).toBe(BASIC_SHELTER_ID);
    expect(runtime.project?.site).toBeTruthy();
    // Full COMPLETE may still need coal for torch lighting — do not invent completion.
    if (!store.getSettlement().shelterComplete) {
      expect(placed).toBeGreaterThan(0);
    }
  }, 180_000);

  it("missing resources: no trees → cannot fabricate shelter success", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [],
    });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    const runtime = new SettlementRuntime();

    const { plan, result } = await tickShelter(fx, store, runtime);
    expect(plan.action).toBe("mineBlock");
    // Gathering with nothing in reach fails honestly.
    expect(result.success).toBe(false);
    expect(store.getSettlement().shelterComplete).toBe(false);
    expect(runtime.project?.status === "COMPLETED").toBeFalsy();
    expect(fx.stats.placed.length).toBe(0);
  }, 60_000);

  it("failed crafting surfaces failure instead of inventing materials", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "oak_log", count: 8 }],
      failCrafts: true,
    });
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 12_000;
    setNavigationBackend(fx.nav);
    const store = newStore();
    const runtime = new SettlementRuntime();

    const result = await executePlan(
      fx.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "force cook path with failing craft",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );
    expect(result.success).toBe(false);
    expect(fx.count("oak_planks")).toBe(0);
    expect(store.getSettlement().shelterComplete).toBe(false);
  }, 60_000);

  it("invalid building location (water underfoot) refuses without placements", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "oak_planks", count: 32 }],
    });
    world.blocks.set("0,64,0", "water");
    world.blocks.set("0,65,0", "water");
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    const runtime = new SettlementRuntime();

    const result = await executePlan(
      fx.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "water hazard",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("HAZARD_BLOCKED");
    expect(fx.stats.placed.length).toBe(0);
  }, 30_000);

  it("construction interrupted midway resumes without restarting from zero placements", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: manyTrees(),
      inventory: [],
    });
    seedClearPad(world.blocks);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 20_000;
    setNavigationBackend(fx.nav);
    const store = newStore();
    const runtime = new SettlementRuntime();

    let placedBefore = 0;
    for (let i = 0; i < 80; i += 1) {
      await tickShelter(fx, store, runtime);
      placedBefore = runtime.project?.placed ?? 0;
      if (placedBefore >= 1) break;
    }
    expect(placedBefore).toBeGreaterThan(0);
    const site = runtime.project?.site;
    const stage = runtime.project?.stage;

    const abort = new AbortController();
    fx.ctx.signal = abort.signal;
    abort.abort();
    await executePlan(
      fx.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "resume after abort",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );

    fx.ctx.signal = undefined;
    await executePlan(
      fx.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "continue",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );

    expect(runtime.project?.placed ?? 0).toBeGreaterThanOrEqual(placedBefore);
    expect(runtime.project?.site).toEqual(site);
    // Same project continues — not a brand-new zeroed build.
    expect(runtime.project?.stage).toBeTruthy();
    expect(stage).toBeTruthy();
  }, 180_000);

  it("two citizens: second cannot steal the first's claimed construction site", async () => {
    const world = createSharedCraftWorld();
    const trees = manyTrees();
    const a = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees,
      inventory: [{ name: "oak_planks", count: 40 }],
    });
    const b = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 1.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "oak_planks", count: 40 }],
    });
    seedClearPad(world.blocks);
    a.ctx.citizenId = "citizen_atlas";
    b.ctx.citizenId = "citizen_maya";
    a.ctx.timeoutMs = 20_000;
    b.ctx.timeoutMs = 20_000;
    setNavigationBackend(a.nav);

    const store = newStore("citizen_atlas", "Atlas");
    store.upsertCitizen({
      id: "citizen_maya",
      name: "Maya",
      minecraftUsername: "Maya",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "online",
    });
    const runtime = new SettlementRuntime();

    // First citizen starts the shelter and claims progress.
    for (let i = 0; i < 40; i += 1) {
      setNavigationBackend(a.nav);
      await executePlan(
        a.ctx,
        {
          goal: "settlement",
          task: "build_shelter",
          action: "buildShelter",
          source: "planner",
          reason: "atlas build",
          priority: 0.9,
        },
        store,
        new EventBus(),
        runtime,
      );
      if ((runtime.project?.placed ?? 0) > 0 && runtime.project?.site) break;
    }
    const site = runtime.project?.site;
    expect(site).toBeTruthy();
    const placedByA = runtime.project?.placed ?? 0;
    expect(placedByA).toBeGreaterThan(0);

    // Explicit site claim ownership for the first citizen (shared claim board).
    const key = cellClaimKey(site!.x, site!.y, site!.z);
    expect(runtime.claims.tryClaim("construction_site", key, "citizen_atlas", 60_000)).toBe(true);
    expect(runtime.claims.tryClaim("construction_site", key, "citizen_maya", 60_000)).toBe(false);

    const beforeB = b.stats.placed.length;
    setNavigationBackend(b.nav);
    // Maya still goes through buildShelter; shared project/session belongs to the settlement runtime.
    // She must not be able to take the claimed site key, and must not fabricate a second complete shelter.
    await executePlan(
      b.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "maya attempt",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );
    expect(runtime.claims.tryClaim("construction_site", key, "citizen_maya", 60_000)).toBe(false);
    expect(store.getSettlement().shelterComplete).toBe(false);
    // No duplicated free materials invented for Maya beyond her starting stack usage rules —
    // world placements by Maya should not rewrite Atlas's project to COMPLETE.
    expect(runtime.project?.status).not.toBe("COMPLETED");
    expect(b.stats.placed.length - beforeB).toBeLessThanOrEqual(1);
  }, 180_000);

  it("obtainItem respects plan.count for construction procurement bites", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [],
      inventory: [{ name: "oak_log", count: 16 }],
    });
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 15_000;
    setNavigationBackend(fx.nav);
    const before = fx.count("oak_planks");
    const result = await executePlan(
      fx.ctx,
      {
        goal: "obtain_item",
        task: "obtain_item",
        action: "obtainItem",
        source: "planner",
        reason: "procurement bite",
        priority: 0.7,
        item: "oak_planks",
        count: 8,
      },
      newStore(),
      new EventBus(),
    );
    expect(result.success).toBe(true);
    expect(fx.count("oak_planks") - before).toBeGreaterThanOrEqual(8);
  }, 60_000);

  it("llm cannot invent an unauthorized shelter action as a free win", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [{ name: "oak_planks", count: 64 }],
    });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const store = newStore();
    const runtime = new SettlementRuntime();
    const beforePlaced = fx.stats.placed.length;
    // Not on the cognition allowlist — must fail closed (unlike mapped build_shelter → buildShelter).
    const result = await executePlan(
      fx.ctx,
      {
        goal: "instant_shelter",
        task: "instant_shelter",
        action: "instantCompleteShelter",
        source: "llm",
        reason: "model invented free shelter",
        priority: 0.9,
      },
      store,
      new EventBus(),
      runtime,
    );
    expect(result.success).toBe(false);
    expect(store.getSettlement().shelterComplete).toBe(false);
    expect(fx.stats.placed.length).toBe(beforePlaced);
  }, 30_000);
});
