/**
 * V1 shelter COMPLETE follow-up — empty-start through verified basic_shelter_v1 COMPLETE.
 * Coal ore is observable terrain (not gifted inventory). No fabricated COMPLETE.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, type BodyObservation } from "@civ/shared";
import { BASIC_SHELTER_ID } from "@civ/minecraft-knowledge";
import { obtainItem } from "@civ/skills";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { executePlan } from "./executor.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { SettlementRuntime } from "./settlement-runtime.js";

const evidenceDir = join(process.cwd(), "qa/v1-shelter-complete/evidence");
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
  const dir = mkdtempSync(join(tmpdir(), "shelter-complete-"));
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

function obsFrom(fx: ReturnType<typeof createMineflayerCraftFixture>, over: Partial<BodyObservation> = {}): BodyObservation {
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
  for (let i = 0; i < 16; i += 1) {
    trees.push({ x: 4 + (i % 5) * 2, z: 4 + Math.floor(i / 5) * 3, height: 5 });
  }
  return trees;
}

function coalVeins(): Array<{ x: number; y: number; z: number; block: string }> {
  const ores: Array<{ x: number; y: number; z: number; block: string }> = [];
  for (let i = 0; i < 6; i += 1) {
    ores.push({ x: -2 - (i % 3), y: 63, z: 1 + Math.floor(i / 3), block: "coal_ore" });
  }
  return ores;
}

function seedClearPad(world: Map<string, string>, origin = { x: 2, y: 64, z: 2 }, w = 12, d = 12): void {
  for (let dx = -1; dx < w + 1; dx += 1) {
    for (let dz = -1; dz < d + 1; dz += 1) {
      world.set(`${origin.x + dx},63,${origin.z + dz}`, "grass_block");
      for (let dy = 0; dy <= 4; dy += 1) {
        const key = `${origin.x + dx},${origin.y + dy},${origin.z + dz}`;
        if (!world.get(key)?.endsWith("_log") && !world.get(key)?.includes("ore")) world.set(key, "air");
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

describe("basic_shelter_v1 COMPLETE (offline)", () => {
  it("obtainItem crafts torch from observable coal ore + stick (no gifted torch)", async () => {
    const fx = createMineflayerCraftFixture({
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: [{ x: 3, z: 3, height: 4 }],
      ores: coalVeins(),
      inventory: [
        { name: "stick", count: 2 },
        { name: "wooden_pickaxe", count: 1 },
      ],
    });
    setNavigationBackend(fx.nav);
    const before = fx.count("torch");
    const result = await obtainItem(fx.ctx, "torch", 1);
    expect(result.success).toBe(true);
    expect(fx.count("torch")).toBeGreaterThan(before);
    expect(fx.stats.digs.some((name) => name.includes("coal"))).toBe(true);
    expect(fx.stats.craftCalls.some((c) => c.result === "torch")).toBe(true);
  }, 60_000);

  it("empty inventory + trees + coal ore → verified COMPLETE shelter", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: manyTrees(),
      ores: coalVeins(),
      inventory: [],
    });
    seedClearPad(world.blocks);
    // Keep coal cells (seedClearPad skips ore keys when already set — re-apply veins).
    for (const ore of coalVeins()) world.blocks.set(`${ore.x},${ore.y},${ore.z}`, ore.block);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 25_000;
    expect(fx.totalItems()).toBe(0);
    setNavigationBackend(fx.nav);

    const store = newStore();
    const runtime = new SettlementRuntime();
    const events = new EventBus();
    const trace: Array<{ action: string; success: boolean; code?: string; stage?: string; placed?: number }> = [];

    let complete = false;
    for (let i = 0; i < 220; i += 1) {
      const { plan, result } = await tickShelter(fx, store, runtime, events);
      trace.push({
        action: plan.action,
        success: result.success,
        code: result.success ? undefined : result.code,
        stage: runtime.project?.stage,
        placed: runtime.project?.placed,
      });
      if (store.getSettlement().shelterComplete && runtime.project?.status === "COMPLETED") {
        complete = true;
        break;
      }
      if (!result.success && result.code === "SITE_UNSUITABLE") break;
      // Non-retryable material failure after optional drop — stop rather than spin.
      if (
        !result.success &&
        result.retryable === false &&
        Boolean((result.details as { optionalDropped?: boolean } | undefined)?.optionalDropped)
      ) {
        break;
      }
    }

    const site = runtime.project?.site;
    const worldPlaced = fx.stats.placed.filter((p) => p.name.endsWith("_planks") || p.name.endsWith("_door") || p.name === "chest" || p.name === "torch");
    writeFileSync(
      join(evidenceDir, "empty-start-complete.json"),
      `${JSON.stringify(
        {
          complete,
          shelterComplete: store.getSettlement().shelterComplete,
          project: runtime.project
            ? {
                blueprintId: runtime.project.blueprintId,
                status: runtime.project.status,
                stage: runtime.project.stage,
                placed: runtime.project.placed,
                total: runtime.project.total,
                site: runtime.project.site,
                extras: runtime.project.session?.extras,
              }
            : null,
          digs: {
            logs: fx.stats.digs.filter((n) => n.endsWith("_log")).length,
            coal: fx.stats.digs.filter((n) => n.includes("coal")).length,
          },
          crafts: fx.stats.craftCalls.filter((c) =>
            ["torch", "oak_door", "chest", "wooden_pickaxe", "oak_planks"].includes(c.result),
          ),
          worldPlacements: fx.stats.placed.length,
          samplePlacements: worldPlaced.slice(0, 20),
          inventory: Object.fromEntries(fx.bot.inventory.items().map((item) => [item.name, item.count])),
          siteBlocks: site
            ? {
                door: fx.blockAtCell(site.x + 1, site.y + 1, site.z),
                doorUpper: fx.blockAtCell(site.x + 1, site.y + 2, site.z),
              }
            : null,
          traceTail: trace.slice(-30),
          ticks: trace.length,
        },
        null,
        2,
      )}\n`,
    );

    expect(fx.stats.digs.some((n) => n.endsWith("_log"))).toBe(true);
    expect(fx.stats.craftCalls.length).toBeGreaterThan(0);
    expect(runtime.project?.blueprintId).toBe(BASIC_SHELTER_ID);
    expect(complete, "must reach verified shelterComplete via real pipeline").toBe(true);
    expect(store.getSettlement().shelterComplete).toBe(true);
    expect(runtime.project?.status).toBe("COMPLETED");
    expect(fx.stats.placed.some((p) => p.name.endsWith("_door"))).toBe(true);
    // Lighting when coal was reachable.
    expect(fx.stats.digs.some((n) => n.includes("coal")) || fx.stats.craftCalls.some((c) => c.result === "torch")).toBe(true);
  }, 300_000);

  it("no coal ore: drops optional lighting without endless ITEM_NOT_FOUND retries and can still COMPLETE", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: manyTrees(),
      ores: [],
      inventory: [],
    });
    seedClearPad(world.blocks);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 25_000;
    setNavigationBackend(fx.nav);

    const store = newStore();
    const runtime = new SettlementRuntime();
    let sawOptionalDrop = false;
    let complete = false;
    let torchNotFoundStreak = 0;

    for (let i = 0; i < 220; i += 1) {
      const { result } = await tickShelter(fx, store, runtime);
      const failDetails = !result.success
        ? (result.details as { optionalDropped?: boolean; item?: string } | undefined)
        : undefined;
      if (failDetails?.optionalDropped) sawOptionalDrop = true;
      if (!result.success && result.code === "ITEM_NOT_FOUND" && failDetails?.item === "torch") {
        torchNotFoundStreak += 1;
      } else {
        torchNotFoundStreak = 0;
      }
      expect(torchNotFoundStreak, "must not spin forever on missing torch").toBeLessThan(8);
      if (store.getSettlement().shelterComplete) {
        complete = true;
        break;
      }
      if (!result.success && result.retryable === false) {
        // After optional drop, a later required miss is terminal for this tick path.
        if (runtime.project?.session && !(runtime.project.session.extras ?? []).includes("lighting")) {
          sawOptionalDrop = true;
        }
      }
    }

    writeFileSync(
      join(evidenceDir, "no-coal-recovery.json"),
      `${JSON.stringify(
        {
          complete,
          sawOptionalDrop,
          extras: runtime.project?.session?.extras,
          status: runtime.project?.status,
          shelterComplete: store.getSettlement().shelterComplete,
          coalDigs: fx.stats.digs.filter((n) => n.includes("coal")).length,
        },
        null,
        2,
      )}\n`,
    );

    expect(sawOptionalDrop || complete || !(runtime.project?.session?.extras ?? []).includes("lighting")).toBe(true);
    expect(fx.stats.digs.filter((n) => n.includes("coal")).length).toBe(0);
    // With door+chest craftable from wood, COMPLETE remains reachable without lighting.
    expect(complete).toBe(true);
    expect(store.getSettlement().shelterComplete).toBe(true);
  }, 300_000);

  it("interrupt mid-build then resume reaches COMPLETE without zeroing placements", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees: manyTrees(),
      ores: coalVeins(),
      inventory: [],
    });
    seedClearPad(world.blocks);
    for (const ore of coalVeins()) world.blocks.set(`${ore.x},${ore.y},${ore.z}`, ore.block);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 25_000;
    setNavigationBackend(fx.nav);

    const store = newStore();
    const runtime = new SettlementRuntime();
    let placedBefore = 0;

    for (let i = 0; i < 120; i += 1) {
      await tickShelter(fx, store, runtime);
      placedBefore = runtime.project?.placed ?? 0;
      if (placedBefore >= 3) break;
    }
    expect(placedBefore).toBeGreaterThanOrEqual(3);

    const ac = new AbortController();
    fx.ctx.signal = ac.signal;
    ac.abort();
    await executePlan(
      fx.ctx,
      {
        goal: "settlement",
        task: "build_shelter",
        action: "buildShelter",
        source: "planner",
        reason: "interrupt",
        priority: 0.7,
      },
      store,
      new EventBus(),
      runtime,
    );
    delete fx.ctx.signal;

    const placedAfterAbort = runtime.project?.placed ?? 0;
    expect(placedAfterAbort).toBeGreaterThanOrEqual(placedBefore);

    let complete = false;
    for (let i = 0; i < 200; i += 1) {
      await tickShelter(fx, store, runtime);
      if (store.getSettlement().shelterComplete) {
        complete = true;
        break;
      }
    }
    expect(complete).toBe(true);
    expect(runtime.project?.placed ?? 0).toBeGreaterThanOrEqual(placedAfterAbort);
  }, 300_000);
});
