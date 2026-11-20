/**
 * Round 22 — truthful shelter completion accounting, optional validation, coal/charcoal identity.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASIC_SHELTER_ID,
  WORKSHOP_CABIN_ID,
  expandBlueprint,
  getBlueprint,
  resolveMaterials,
  validateExpandedStructure,
  worldPosition,
} from "@civ/minecraft-knowledge";
import {
  countRequiredPlaceable,
  createBuildSession,
  obtainItem,
  recountSessionProgress,
} from "@civ/skills";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { EventBus } from "@civ/shared";
import { executePlan } from "./executor.js";
import { planCitizen } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { SettlementRuntime } from "./settlement-runtime.js";

const evidenceDir = join(process.cwd(), "qa/v1-shelter-r22/evidence");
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

function fillRequired(
  expanded: ReturnType<typeof expandBlueprint>,
  origin: { x: number; y: number; z: number },
  world: Map<string, string>,
  opts?: { skipRoof?: boolean; skipDoor?: boolean; skipFloor?: boolean },
): void {
  for (const block of expanded.blocks) {
    if (block.optional) continue;
    if (opts?.skipRoof && block.role === "roof") continue;
    if (opts?.skipDoor && block.role === "door") continue;
    if (opts?.skipFloor && block.role === "floor") continue;
    const pos = worldPosition(origin, block.dx, block.dy, block.dz, expanded.blueprint.footprint, expanded.facing);
    if (block.skipIfSolid) {
      world.set(`${pos.x},${pos.y},${pos.z}`, "stone");
      continue;
    }
    const name =
      block.role === "door"
        ? "oak_door"
        : block.role === "chest"
          ? "chest"
          : block.role === "lighting"
            ? "torch"
            : "oak_planks";
    world.set(`${pos.x},${pos.y},${pos.z}`, name);
  }
}

describe("R22 completion counters", () => {
  it("documents why placed/total/worldPlacements previously diverged", () => {
    const bp = getBlueprint(BASIC_SHELTER_ID)!;
    const materials = resolveMaterials(bp, { oak_planks: 64, oak_door: 1, chest: 1, torch: 1 });
    const expanded = expandBlueprint(bp, materials, "south", ["chest", "lighting"]);
    const all = expanded.blocks.length;
    const noSkip = expanded.blocks.filter((b) => !b.skipIfSolid).length;
    const required = countRequiredPlaceable(expanded);
    const implied = expanded.blocks.filter((b) => b.impliedBySibling).length;
    const skip = expanded.blocks.filter((b) => b.skipIfSolid).length;
    const analysis = {
      all,
      legacyRevalidateTotal_noSkip: noSkip,
      requiredPlaceable_total: required,
      impliedSiblings: implied,
      skipIfSolidFoundation: skip,
      explanation:
        "Old revalidate counted skipIfSolid into placed while total excluded them (and inconsistently included implied in total). Evidence placed=58 was all-cells; total=46 was noSkip; worldPlacements≈47 includes door upper half from fixture.",
    };
    writeFileSync(join(evidenceDir, "counter-divergence.json"), `${JSON.stringify(analysis, null, 2)}\n`);
    expect(all).toBe(58);
    expect(noSkip).toBe(46);
    expect(required).toBe(45);
    expect(skip).toBe(12);
    expect(implied).toBe(1);
  });

  it("session.placed and session.total use the same required-placeable set; observedSatisfied is separate", async () => {
    const world = createSharedCraftWorld();
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      inventory: [
        { name: "oak_planks", count: 64 },
        { name: "oak_door", count: 1 },
        { name: "chest", count: 1 },
        { name: "torch", count: 4 },
      ],
    });
    setNavigationBackend(fx.nav);
    const origin = { x: 10, y: 64, z: 10 };
    for (let dx = 0; dx < 6; dx += 1) {
      for (let dz = 0; dz < 5; dz += 1) {
        world.blocks.set(`${origin.x + dx},63,${origin.z + dz}`, "stone");
        for (let dy = 0; dy <= 4; dy += 1) world.blocks.set(`${origin.x + dx},${origin.y + dy},${origin.z + dz}`, "air");
      }
    }
    const session = createBuildSession({
      blueprintId: BASIC_SHELTER_ID,
      origin,
      facing: "south",
      extras: ["chest", "lighting"],
      materials: resolveMaterials(getBlueprint(BASIC_SHELTER_ID)!, {
        oak_planks: 64,
        oak_door: 1,
        chest: 1,
        torch: 1,
      }),
    });
    expect(session.total).toBe(countRequiredPlaceable(expandBlueprint(getBlueprint(BASIC_SHELTER_ID)!, session.materials, "south", session.extras)));

    // Seed a complete required structure in the fixture world (including optionals).
    const expanded = expandBlueprint(getBlueprint(BASIC_SHELTER_ID)!, session.materials, "south", session.extras);
    fillRequired(expanded, origin, world.blocks);
    for (const block of expanded.blocks.filter((b) => b.optional)) {
      const pos = worldPosition(origin, block.dx, block.dy, block.dz, expanded.blueprint.footprint, "south");
      world.blocks.set(`${pos.x},${pos.y},${pos.z}`, block.role === "lighting" ? "torch" : "chest");
    }

    const progress = recountSessionProgress(fx.ctx, session);
    expect(progress.total).toBe(session.total);
    expect(progress.placed).toBe(progress.total);
    expect(progress.placed).toBeLessThanOrEqual(progress.total);
    // observed includes foundation skipIfSolid + implied door upper — may exceed required total
    expect(progress.observedSatisfied).toBeGreaterThan(progress.total);
    expect(progress.observedSatisfied).not.toBe(progress.placed);
    // Never clamp: if we hypothetically had more observed, placed stays on required set only
    expect(progress.placed).toBe(countRequiredPlaceable(expanded));
  });
});

describe("R22 optional structure validation", () => {
  const origin = { x: 0, y: 64, z: 0 };

  function shelterExpanded(extras: Array<"chest" | "lighting" | "crafting_table"> = ["chest", "lighting"]) {
    const bp = getBlueprint(BASIC_SHELTER_ID)!;
    const materials = resolveMaterials(bp, { oak_planks: 64, oak_door: 1, chest: 1, torch: 1, crafting_table: 1 });
    return expandBlueprint(bp, materials, "south", extras);
  }

  it("missing optional lighting is legitimate COMPLETE", () => {
    const expanded = shelterExpanded(["chest", "lighting"]);
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world);
    // chest present, lighting absent
    for (const block of expanded.blocks.filter((b) => b.role === "chest")) {
      const pos = worldPosition(origin, block.dx, block.dy, block.dz, expanded.blueprint.footprint, "south");
      world.set(`${pos.x},${pos.y},${pos.z}`, "chest");
    }
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
  });

  it("missing required roof always blocks COMPLETE", () => {
    const expanded = shelterExpanded();
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world, { skipRoof: true });
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(false);
    expect(report.failures).toContain("ROOF_INCOMPLETE");
    expect(report.failures).toContain("STRUCTURE_INCOMPLETE");
  });

  it("missing required door always blocks COMPLETE", () => {
    const expanded = shelterExpanded();
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world, { skipDoor: true });
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(false);
    expect(report.failures).toContain("ENTRANCE_BLOCKED");
  });

  it("missing required floor always blocks COMPLETE", () => {
    const expanded = shelterExpanded();
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world, { skipFloor: true });
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(false);
    expect(report.failures).toContain("STRUCTURE_INCOMPLETE");
  });

  it("wrong optional lighting is not counted as correctly placed", () => {
    const expanded = shelterExpanded(["lighting"]);
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world);
    const light = expanded.blocks.find((b) => b.role === "lighting")!;
    const pos = worldPosition(origin, light.dx, light.dy, light.dz, expanded.blueprint.footprint, "south");
    world.set(`${pos.x},${pos.y},${pos.z}`, "dirt"); // wrong optional
    const withWrong = validateExpandedStructure(expanded, origin, (p) => world.get(`${p.x},${p.y},${p.z}`));
    world.set(`${pos.x},${pos.y},${pos.z}`, "torch");
    const withCorrect = validateExpandedStructure(expanded, origin, (p) => world.get(`${p.x},${p.y},${p.z}`));
    expect(withWrong.placed).toBeLessThan(withCorrect.placed);
    // Dirt in a head-clearance cell must not silently pass as a fine interior
    if (light.dy >= 2) {
      expect(withWrong.failures).toContain("INTERIOR_UNREACHABLE");
    }
  });

  it("optional torch cannot conceal a missing roof", () => {
    const expanded = shelterExpanded(["lighting"]);
    const world = new Map<string, string>();
    fillRequired(expanded, origin, world, { skipRoof: true });
    for (const block of expanded.blocks.filter((b) => b.role === "lighting")) {
      const pos = worldPosition(origin, block.dx, block.dy, block.dz, expanded.blueprint.footprint, "south");
      world.set(`${pos.x},${pos.y},${pos.z}`, "torch");
    }
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(false);
    expect(report.failures).toContain("ROOF_INCOMPLETE");
  });

  it("workshop cabin still requires crafting_table when it is a required feature", () => {
    const bp = getBlueprint(WORKSHOP_CABIN_ID)!;
    expect(bp.requiredFeatures).toContain("crafting_table");
    const materials = resolveMaterials(bp, {
      oak_planks: 200,
      oak_door: 1,
      chest: 1,
      torch: 1,
      crafting_table: 1,
    });
    const expanded = expandBlueprint(bp, materials, "south", ["chest", "lighting", "crafting_table"]);
    const world = new Map<string, string>();
    for (const block of expanded.blocks) {
      if (block.feature === "crafting_table" || block.role === "crafting_table") continue;
      if (block.optional) continue;
      const pos = worldPosition(origin, block.dx, block.dy, block.dz, bp.footprint, "south");
      if (block.skipIfSolid) {
        world.set(`${pos.x},${pos.y},${pos.z}`, "stone");
        continue;
      }
      const name =
        block.role === "door"
          ? "oak_door"
          : block.role === "chest"
            ? "chest"
            : block.role === "lighting"
              ? "torch"
              : "oak_planks";
      world.set(`${pos.x},${pos.y},${pos.z}`, name);
    }
    const report = validateExpandedStructure(expanded, origin, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
    expect(report.ok).toBe(false);
    expect(report.failures).toContain("STRUCTURE_INCOMPLETE");
  });
});

describe("R22 coal vs charcoal identity", () => {
  it("obtainItem(charcoal) does not succeed with only coal in inventory", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [
        { name: "coal", count: 8 },
        { name: "stick", count: 8 },
      ],
    });
    setNavigationBackend(fx.nav);
    const result = await obtainItem(fx.ctx, "charcoal", 1);
    expect(result.success).toBe(false);
    expect(fx.count("charcoal")).toBe(0);
    expect(fx.count("coal")).toBe(8);
    if (!result.success) {
      expect(result.details?.item).toBe("charcoal");
    }
  }, 30_000);

  it("obtainItem(charcoal) succeeds only when charcoal is actually held", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [{ name: "charcoal", count: 2 }],
    });
    setNavigationBackend(fx.nav);
    const result = await obtainItem(fx.ctx, "charcoal", 1);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.item).toBe("charcoal");
      expect(result.data.count).toBe(2);
    }
  }, 15_000);

  it("obtainItem(torch) with coal ore crafts torch without inventing charcoal", async () => {
    const fx = createMineflayerCraftFixture({
      ores: [
        { x: 2, y: 63, z: 1, block: "coal_ore" },
        { x: 3, y: 63, z: 1, block: "coal_ore" },
      ],
      inventory: [
        { name: "stick", count: 4 },
        { name: "wooden_pickaxe", count: 1 },
      ],
    });
    setNavigationBackend(fx.nav);
    const beforeCharcoal = fx.count("charcoal");
    const result = await obtainItem(fx.ctx, "torch", 1);
    expect(result.success).toBe(true);
    expect(fx.count("torch")).toBeGreaterThan(0);
    expect(fx.count("charcoal")).toBe(beforeCharcoal);
    expect(fx.stats.craftCalls.some((c) => c.result === "torch")).toBe(true);
  }, 60_000);

  it("obtainItem(torch) fails honestly with no coal ore and no fuel", async () => {
    const fx = createMineflayerCraftFixture({
      ores: [],
      trees: [],
      inventory: [{ name: "stick", count: 4 }],
    });
    setNavigationBackend(fx.nav);
    const result = await obtainItem(fx.ctx, "torch", 1);
    expect(result.success).toBe(false);
    expect(fx.count("torch")).toBe(0);
    expect(fx.count("charcoal")).toBe(0);
  }, 30_000);

  it("obtainItem(torch) cancellation preserves inventory", async () => {
    const fx = createMineflayerCraftFixture({
      ores: [{ x: 2, y: 63, z: 1, block: "coal_ore" }],
      inventory: [
        { name: "stick", count: 4 },
        { name: "wooden_pickaxe", count: 1 },
      ],
    });
    setNavigationBackend(fx.nav);
    const ac = new AbortController();
    fx.ctx.signal = ac.signal;
    ac.abort();
    const before = fx.totalItems();
    const result = await obtainItem(fx.ctx, "torch", 1);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("CANCELLED");
    }
    expect(fx.totalItems()).toBe(before);
    expect(fx.count("torch")).toBe(0);
  }, 15_000);
});

describe("R22 empty-start COMPLETE still truthful after accounting fix", () => {
  it("COMPLETE reports placed <= total on the required-placeable set", async () => {
    const world = createSharedCraftWorld();
    const ores = Array.from({ length: 6 }, (_, i) => ({
      x: -2 - (i % 3),
      y: 63,
      z: 1 + Math.floor(i / 3),
      block: "coal_ore",
    }));
    const trees = Array.from({ length: 16 }, (_, i) => ({
      x: 4 + (i % 5) * 2,
      z: 4 + Math.floor(i / 5) * 3,
      height: 5,
    }));
    const fx = createMineflayerCraftFixture({
      sharedWorld: world,
      start: { x: 0.5, y: 64, z: 0.5 },
      trees,
      ores,
      inventory: [],
    });
    for (let dx = -1; dx < 13; dx += 1) {
      for (let dz = -1; dz < 13; dz += 1) {
        world.blocks.set(`${2 + dx},63,${2 + dz}`, "grass_block");
        for (let dy = 0; dy <= 4; dy += 1) {
          const key = `${2 + dx},${64 + dy},${2 + dz}`;
          if (!world.blocks.get(key)?.endsWith("_log") && !world.blocks.get(key)?.includes("ore")) {
            world.blocks.set(key, "air");
          }
        }
      }
    }
    for (const ore of ores) world.blocks.set(`${ore.x},${ore.y},${ore.z}`, ore.block);
    fx.ctx.citizenId = "citizen_atlas";
    fx.ctx.timeoutMs = 25_000;
    setNavigationBackend(fx.nav);

    const dir = mkdtempSync(join(tmpdir(), "r22-shelter-"));
    tmpDirs.push(dir);
    const store = new CivilizationStore(join(dir, "civ.sqlite"));
    openStores.push(store);
    store.upsertCitizen({
      id: "citizen_atlas",
      name: "Atlas",
      minecraftUsername: "Atlas",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "online",
    });
    const runtime = new SettlementRuntime();
    const events = new EventBus();

    let complete = false;
    for (let i = 0; i < 220; i += 1) {
      const settlement = store.getSettlement();
      const plan = planCitizen({
        citizenId: "citizen_atlas",
        observation: {
          username: "Atlas",
          connected: true,
          spawned: true,
          health: 20,
          food: 18,
          position: fx.ctx.body.position() ?? { x: 0.5, y: 64, z: 0.5 },
          inventory: fx.bot.inventory.items().map((item) => ({ name: item.name, count: item.count })),
          players: [],
          nearby: [],
        },
        settlement: {
          ...settlement,
          needs: settlement.needs?.length ? settlement.needs : ["NEED_HOUSING"],
        },
        assignedNeeds: ["NEED_HOUSING"],
      });
      await executePlan(fx.ctx, plan, store, events, runtime);
      if (store.getSettlement().shelterComplete && runtime.project?.status === "COMPLETED") {
        complete = true;
        break;
      }
    }

    const placed = runtime.project?.placed ?? 0;
    const total = runtime.project?.total ?? 0;
    const observed = runtime.project?.session?.observedSatisfied;
    writeFileSync(
      join(evidenceDir, "complete-accounting.json"),
      `${JSON.stringify(
        {
          complete,
          placed,
          total,
          observedSatisfied: observed,
          worldPlacements: fx.stats.placed.length,
          placedLteTotal: placed <= total,
          blueprintId: runtime.project?.blueprintId,
        },
        null,
        2,
      )}\n`,
    );

    expect(complete).toBe(true);
    expect(placed).toBeLessThanOrEqual(total);
    expect(total).toBeGreaterThan(0);
    // observedSatisfied may exceed total (foundation + implied) — that is intentional and separate
    if (typeof observed === "number") {
      expect(observed).toBeGreaterThanOrEqual(placed);
    }
  }, 300_000);
});
