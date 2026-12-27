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
