/** Down out of a tree without a fall that hurts, on Mineflayer's own physics. */
import { afterEach, expect, it, vi } from "vitest";
import { field, landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import type { SkillContext } from "./context.js";
import { climbDownTree, isUpATree } from "./leave-tree.js";

let world: LandWorld | undefined;
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

/** An oak: a trunk of `trunk` blocks at 0,0 on ground at 63, and a crown two layers thick on top, five wide. */
function oak(at: [number, number, number], trunk = 6, crown = "oak_leaves") {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const top = 63 + trunk;
  world = landWorld(
    field((x, y, z) => {
      if (y <= 63) return y === 63 ? "grass_block" : "dirt";
      if (x === 0 && z === 0 && y <= top) return "oak_log";
      if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && (y === top || y === top + 1)) return crown;
      return "air";
    }),
    at,
  );
  const { bot } = world;
  Object.assign(bot, {
    inventory: { slots: [], items: () => [] },
    equip: async () => undefined,
    unequip: async () => undefined,
  });
  return { bot, ctx: { bot } as unknown as SkillContext };
}

it.each<[string, [number, number, number]]>([
  ["over the trunk", [0.5, 71, 0.5]],
  ["at the rim, over a long drop", [2.5, 71, 1.5]],
])(
  "comes down from the crown %s",
  async (_where, at) => {
    const { bot, ctx } = oak(at);
    expect(isUpATree(ctx)).toBe(true);
    expect(await climbDownTree(ctx)).toMatchObject({ success: true });
    expect(bot.entity.position.y).toBeLessThanOrEqual(67);
    expect(world!.stats.longestFall).toBeLessThanOrEqual(3.1);
    expect(isUpATree(ctx)).toBe(false);
  },
  60_000,
);

it("takes neither the ground nor logs without leaves for a tree", () => {
  expect(isUpATree(oak([5.5, 64, 5.5]).ctx)).toBe(false);
  world?.close();
  expect(isUpATree(oak([0.5, 71, 0.5], 6, "oak_planks").ctx)).toBe(false);
});
