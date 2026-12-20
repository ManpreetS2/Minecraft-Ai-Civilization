/** First shelter site must be near the citizen, loaded, solid, dry and reachable. */
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, type Vec3 } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";
import { chooseShelterSite, obstructedBuildCells, SHELTER_SITE_RADIUS } from "./shelter-site.js";
import { starterHut, worldBlocks } from "./blueprint.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

const from: Vec3 = { x: 50, y: 79, z: -65 };
const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

/** Loaded flat grass plain, air above. Cells outside the map are unloaded (undefined). */
function flatWorld(
  overrides: Record<string, string> = {},
  radius = 30,
): (p: Vec3) => string | undefined {
  const blocks = new Map<string, string>();
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      const x = from.x + dx;
      const z = from.z + dz;
      blocks.set(key({ x, y: from.y - 1, z }), "grass_block");
      for (let dy = 0; dy <= 4; dy += 1) blocks.set(key({ x, y: from.y + dy, z }), "air");
    }
  }
  for (const [k, name] of Object.entries(overrides)) blocks.set(k, name);
  return (p) => blocks.get(key(p));
}

const reachable = () => true;

describe("chooseShelterSite", () => {
  it("chooses a nearby flat site, not one 40 blocks away", () => {
    const result = chooseShelterSite({ from, getBlock: flatWorld(), isReachable: reachable });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const distance = Math.hypot(result.origin.x - from.x, result.origin.z - from.z);
    expect(distance).toBeLessThanOrEqual(SHELTER_SITE_RADIUS);
    expect(result.origin.y).toBe(from.y);
  });

  it("skips water: the chosen footprint never touches water", () => {
    const pool: Record<string, string> = {};
    for (let dx = -8; dx <= 2; dx += 1) {
      for (let dz = -8; dz <= 2; dz += 1) {
        pool[key({ x: from.x + dx, y: from.y - 1, z: from.z + dz })] = "water";
      }
    }
    const getBlock = flatWorld(pool);
    const result = chooseShelterSite({ from, getBlock, isReachable: reachable });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (let dx = 0; dx < 4; dx += 1) {
      for (let dz = 0; dz < 3; dz += 1) {
        const floor = { x: result.origin.x + dx, y: result.origin.y - 1, z: result.origin.z + dz };
        expect(getBlock(floor)).not.toBe("water");
      }
    }
  });

  it("skips a site the path probe cannot reach", () => {
    const seen: Vec3[] = [];
    const result = chooseShelterSite({
      from,
      getBlock: flatWorld(),
      isReachable: (origin) => {
        seen.push(origin);
        return seen.length > 1;
      },
    });
    expect(result.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
    if (result.ok) expect(result.origin).toEqual(seen[seen.length - 1]);
  });

  it("fails clearly when no nearby ground is suitable", () => {
    const result = chooseShelterSite({
      from,
      getBlock: () => undefined,
      isReachable: reachable,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/No suitable shelter site/);
  });

  it("skips a site with tree leaves where the walls go and takes the next clear one (#113)", () => {
    const clear = chooseShelterSite({ from, getBlock: flatWorld(), isReachable: reachable });
    expect(clear.ok).toBe(true);
    if (!clear.ok) return;
    // Leaves on the second wall layer of the site the clear world would have chosen.
    const wallCells = worldBlocks(starterHut(), clear.origin).filter(
      (c) => c.position.y > clear.origin.y && c.block.endsWith("_planks"),
    );
    expect(wallCells.length).toBeGreaterThan(2);
    const leaves: Record<string, string> = {};
    for (const cell of wallCells.slice(0, 3)) leaves[key(cell.position)] = "oak_leaves";
    const result = chooseShelterSite({
      from,
      getBlock: flatWorld(leaves),
      isReachable: reachable,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.origin).not.toEqual(clear.origin);
    expect(Math.hypot(result.origin.x - from.x, result.origin.z - from.z)).toBeLessThanOrEqual(
      SHELTER_SITE_RADIUS,
    );
    expect(obstructedBuildCells(result.origin, flatWorld(leaves))).toBe(0);
  });

  it("counts leaves, logs and stone as obstructions, but not grass or air", () => {
    const origin = { x: from.x + 5, y: from.y, z: from.z + 5 };
    const cells = worldBlocks(starterHut(), origin);
    const overrides: Record<string, string> = {
      [key(cells[0]!.position)]: "oak_leaves",
      [key(cells[1]!.position)]: "oak_log",
      [key(cells[2]!.position)]: "stone",
      [key(cells[3]!.position)]: "short_grass",
      [key(cells[4]!.position)]: "tall_grass",
    };
    expect(obstructedBuildCells(origin, flatWorld(overrides))).toBe(3);
    expect(obstructedBuildCells(origin, flatWorld())).toBe(0);
  });

  it("fails clearly, naming the cause, when every nearby site has leaves in the wall volume", () => {
    const leaves: Record<string, string> = {};
    for (let dx = -SHELTER_SITE_RADIUS - 8; dx <= SHELTER_SITE_RADIUS + 8; dx += 1) {
      for (let dz = -SHELTER_SITE_RADIUS - 8; dz <= SHELTER_SITE_RADIUS + 8; dz += 1) {
        leaves[key({ x: from.x + dx, y: from.y + 2, z: from.z + dz })] = "oak_leaves";
      }
    }
    const result = chooseShelterSite({
      from,
      getBlock: flatWorld(leaves),
      isReachable: reachable,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/leaves or other blocks where the walls go/);
  });

  it("fails clearly when every probed site is unreachable", () => {
    const result = chooseShelterSite({
      from,
      getBlock: flatWorld(),
      isReachable: () => false,
    });
    expect(result.ok).toBe(false);
  });
});

describe("buildShelter site selection", () => {
  const shelterPlan: PlannedTask = {
    goal: "build_shelter",
    task: "build_shelter",
    action: "buildShelter",
    source: "planner",
    reason: "shelter",
    priority: 1,
  };

  it("saves no origin and fails with SITE_UNSUITABLE when the path probe refuses every site", async () => {
    setNavigationBackend({
      ...stubNavOk(),
      probeReachability: () => ({ reachable: false, cost: Number.POSITIVE_INFINITY }),
    } as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      const harness = createProductionHarness({ origin: from, inventory: [] });
      harness.ctx.citizenId = "citizen_atlas";
      const result = await executePlan(harness.ctx, shelterPlan, store, new EventBus());
      expect(result.success).toBe(false);
      if (!result.success) expect(result.code).toBe("SITE_UNSUITABLE");
      expect(store.getSettlement().origin).toBeUndefined();
      expect(harness.placeRequests).toEqual([]);
    } finally {
      store.close();
    }
  });
});
