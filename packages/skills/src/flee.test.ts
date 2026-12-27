import {
  field,
  landWorld,
  type LandWorld,
  type Terrain,
} from "@civ/minecraft-adapter/testing/land";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flee, wander } from "./movement.js";
import type { SkillContext } from "./context.js";

let world: LandWorld | undefined;
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

const ZOMBIE = { x: -3.5, y: 64, z: 0.5 };

async function fleeIn(terrain: Terrain) {
  world = landWorld(terrain, [0.5, 64, 0.5]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const result = await flee({ bot: world.bot } as SkillContext, ZOMBIE, 18);
  const { x, z } = world.bot.entity.position;
  return { result, away: Math.hypot(x - ZOMBIE.x, z - ZOMBIE.z) };
}

describe("flee", () => {
  // Seen on a real server at night: the point straight away from the zombie was up in a tree, and the citizen stood
  // below it until the zombie had killed it.
  it("runs to ground it can reach, not to the top of a wood", async () => {
    const { result, away } = await fleeIn(
      field((x, y, z) => {
        if (x < 13 || x > 24 || Math.abs(z) > 5) return undefined;
        return y >= 64 && y < 66 ? "oak_leaves" : undefined;
      }),
    );
    expect(result).toMatchObject({ success: true });
    expect(away).toBeGreaterThan(14);
    expect(result.durationMs).toBeLessThan(8_000);
  }, 40_000);

  it("runs round a wall that stands behind it", async () => {
    const { result, away } = await fleeIn(
      field((x, y, z) => (x === 4 && Math.abs(z) < 7 && y >= 64 && y < 68 ? "stone" : undefined)),
    );
    expect(result).toMatchObject({ success: true });
    expect(away).toBeGreaterThan(14);
  }, 40_000);
});

// On a real server more than half of the walks to explore failed: the point 24 blocks away was up a tree or in a hill.
it("wanders to ground it can reach", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  world = landWorld(
    field((x, y) => (x > 15 && y >= 64 && y < 67 ? "oak_leaves" : undefined)),
    [0.5, 64, 0.5],
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(await wander({ bot: world.bot } as SkillContext, 24)).toMatchObject({ success: true });
  expect(world.bot.entity.position.x).toBeGreaterThan(10);
}, 40_000);
