import { expect, it } from "vitest";
import { BASIC_SHELTER_ID, concreteBlock, expandBlueprint, getBlueprint, worldPosition } from "@civ/minecraft-knowledge";
import { createBuildSession, recountSessionProgress } from "@civ/skills";
import { createMineflayerCraftFixture } from "@civ/skills/testing";

it("counts observed floor cells after the first missing cell", () => {
  const fixture = createMineflayerCraftFixture();
  const origin = { x: 10, y: 64, z: 10 };
  const session = createBuildSession({ blueprintId: BASIC_SHELTER_ID, origin });
  const blueprint = getBlueprint(BASIC_SHELTER_ID)!;
  const expanded = expandBlueprint(blueprint, session.materials, session.facing, session.extras);
  const cellKey = (block: typeof expanded.blocks[number]) => {
    const cell = worldPosition(origin, block.dx, block.dy, block.dz, blueprint.footprint, session.facing);
    return [cell.x, cell.y, cell.z].join(",");
  };
  for (const block of expanded.blocks) {
    fixture.world.set(cellKey(block), concreteBlock(block, session.materials));
  }
  const complete = recountSessionProgress(fixture.ctx, session);
  const floor = expanded.blocks.find((block) => block.stage === "FLOOR" && !block.skipIfSolid && !block.optional)!;
  fixture.world.set(cellKey(floor), "air");
  const partial = recountSessionProgress(fixture.ctx, session);
  expect(complete).toEqual({ placed: 45, total: 45, observedSatisfied: 58, firstIncomplete: undefined });
  expect(partial).toEqual({ placed: 44, total: 45, observedSatisfied: 57, firstIncomplete: "FLOOR" });
});
