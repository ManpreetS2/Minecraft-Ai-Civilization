/** Clearing a building site on a forest floor: one drop that cannot be reached must not cost time after every cell. */
import { field, landWorld } from "@civ/minecraft-adapter/testing/land";
import { fail } from "@civ/shared";
import { expect, it, vi } from "vitest";
import { advanceBlueprintBuild, createBuildSession } from "./blueprint-build.js";
import type { SkillContext } from "./context.js";

const pickups = vi.hoisted(() => ({ tried: 0 }));
vi.mock("./inventory-service.js", async (original) => ({
  ...(await original<object>()),
  pickupDroppedItem: async () => {
    pickups.tried += 1;
    return fail("TARGET_UNREACHABLE", "it lies in a tree", 0, true);
  },
}));

it("looks for drops once, when the ground is clear", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const litter = (x: number, y: number, z: number) => y === 64 && x >= 1 && x <= 3 && z === 1;
  const land = landWorld(
    field((x, y, z) => (litter(x, y, z) ? "leaf_litter" : undefined)),
    [0.5, 64, 0.5],
  );
  const ctx = {
    bot: Object.assign(land.bot, { nearestEntity: () => null }),
    body: { position: () => land.bot.entity.position, nearbyEntities: () => [] },
  } as unknown as SkillContext;
  const session = createBuildSession({ origin: { x: 1, y: 64, z: 1 } });
  // Nothing is carried, so it stops when the first block is to be placed.
  await advanceBlueprintBuild(ctx, session, { known: [], maxPlacements: 1 });
  land.close();
  expect(session.stage).not.toBe("SITE_CLEARING");
  expect(
    [1, 2, 3].map(
      (x) => land.bot.blockAt(land.bot.entity.position.offset(0, 0, 0).set(x, 64, 1))?.name,
    ),
  ).toEqual(["air", "air", "air"]);
  expect(pickups.tried).toBe(1);
}, 30_000);

// On a real server the citizen went looking for a way up to them, and dug at the leaves from 17 blocks away.
it("clears leaves over the site while it stands below them", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const leaves = (x: number, y: number, z: number) =>
    y >= 67 && y <= 69 && x >= 0 && x <= 8 && z >= 0 && z <= 8;
  const land = landWorld(
    // A hill far off from which the leaves can be walked on, and a hole under the first of them.
    field((x, y, z) =>
      x === 1 && z === 1 && (y === 63 || y === 62)
        ? "air"
        : leaves(x, y, z)
          ? "oak_leaves"
          : x > 8 && y >= 64 && y < 64 + (16 - x)
            ? "dirt"
            : undefined,
    ),
    [-3.5, 64, 2.5],
  );
  const { bot } = land;
  const dig = bot.dig.bind(bot);
  const from: number[][] = [];
  bot.dig = (async (block: Parameters<typeof dig>[0]) => {
    const { x, y, z } = bot.entity.position;
    from.push([y, Math.hypot(block.position.x + 0.5 - x, block.position.z + 0.5 - z)]);
    await dig(block);
  }) as typeof bot.dig;
  const ctx = {
    bot: Object.assign(bot, { nearestEntity: () => null }),
    body: { position: () => bot.entity.position, nearbyEntities: () => [] },
  } as unknown as SkillContext;
  const session = createBuildSession({ origin: { x: 1, y: 64, z: 1 } });
  await advanceBlueprintBuild(ctx, session, { known: [], maxPlacements: 1 });
  land.close();
  expect(session.stage).not.toBe("SITE_CLEARING");
  expect(from.length).toBeGreaterThan(10);
  expect(Math.max(...from.map(([y]) => y!))).toBeLessThan(65);
  expect(Math.max(...from.map(([, side]) => side!))).toBeLessThan(5);
}, 120_000);

/**
 * The doorway is one step up, and a jump needs three free cells: with leaves two blocks over the doorstep two shelters
 * on a real server were finished and could not be entered.
 */
it("clears the leaves over the doorstep, and leaves the trunk beside it", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  // The door is at 3,64,1 and faces the low z side.
  const land = landWorld(
    field((x, y, z) =>
      x === 2 && z === 0 && y >= 64 ? "oak_log" : y === 66 && z <= 0 ? "oak_leaves" : undefined,
    ),
    [4.5, 64, -3.5],
  );
  const { bot } = land;
  const ctx = {
    bot: Object.assign(bot, { nearestEntity: () => null }),
    body: { position: () => bot.entity.position, nearbyEntities: () => [] },
  } as unknown as SkillContext;
  const session = createBuildSession({ facing: "south", origin: { x: 1, y: 64, z: 1 } });
  await advanceBlueprintBuild(ctx, session, { known: [], maxPlacements: 1 });
  land.close();
  const name = (x: number, y: number, z: number) =>
    bot.blockAt(bot.entity.position.offset(0, 0, 0).set(x, y, z))?.name;
  expect(session.stage).not.toBe("SITE_CLEARING");
  expect([name(3, 66, 0), name(2, 66, 0), name(5, 66, 0)]).toEqual([
    "air",
    "oak_log",
    "oak_leaves",
  ]);
}, 30_000);
