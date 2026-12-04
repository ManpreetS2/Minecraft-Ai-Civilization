/**
 * Round-27 contract coverage (additive). Claude 2's T8.2/T8.6 CHARACTERIZATION rows
 * document the pre-fix inflated placed counter (58/46); this file asserts the repaired semantics.
 */
import { afterAll, describe, expect, it } from "vitest";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint, resolveMaterials } from "@civ/minecraft-knowledge";
import { cleanupRig, clearPad, coal, isComplete, makeCitizen, makeWorld, runUntil, trees, buildTick } from "./support/rig.js";

afterAll(() => cleanupRig());

const gifted = () => [
  { name: "oak_planks", count: 70 },
  { name: "oak_door", count: 1 },
  { name: "chest", count: 1 },
  { name: "torch", count: 1 },
];

describe("T8 round-27 contract (required-placeable counters)", () => {
  it("R27.1 completed gifted shelter reports placed and total on the same required-placeable basis (45/45 here)", async () => {
    const { world } = makeWorld();
    const c = makeCitizen({ world, inventory: gifted() });
    clearPad(world.blocks);
    await runUntil(c, () => isComplete(c), 120, async (cc) => ({
      plan: { action: "buildShelter" } as never,
      result: await buildTick(cc),
    }));
    const bp = getBlueprint(BASIC_SHELTER_ID)!;
    const planned = expandBlueprint(bp, resolveMaterials(bp, {}), "south", ["chest", "lighting"]).blocks.filter(
      (b) => !b.skipIfSolid && !b.impliedBySibling,
    ).length;
    expect(planned).toBe(45);
    expect(c.runtime.project?.placed).toBe(planned);
    expect(c.runtime.project?.total).toBe(planned);
    expect(c.runtime.project!.placed).toBeLessThanOrEqual(c.runtime.project!.total);
  });

  it("R27.2 empty-start procurement path uses the same counter semantics when complete", async () => {
    const { world } = makeWorld();
    const c = makeCitizen({ world, trees: trees(16), ores: coal(6), inventory: [] });
    clearPad(world.blocks);
    for (const o of coal(6)) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
    await runUntil(c, () => isComplete(c), 260);
    expect(isComplete(c)).toBe(true);
    expect(c.runtime.project!.placed).toBeLessThanOrEqual(c.runtime.project!.total);
    expect(c.runtime.project?.placed).toBe(c.runtime.project?.total);
  });
});