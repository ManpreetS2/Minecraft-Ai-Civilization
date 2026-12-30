/** Stone under a forest floor, on Mineflayer's own physics and the real pathfinder. */
import { afterEach, expect, it, vi } from "vitest";
import { navigationBackend } from "@civ/minecraft-adapter";
import { field, landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import type { SkillContext } from "./context.js";
import { climbOutOfHole, digStairsTo, holeAround } from "./dig-stairs.js";

const STONE = ["stone", "cobblestone", "deepslate"];
let world: LandWorld | undefined;
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

/** Litter on grass, four blocks of dirt, then stone: what the first run on a real server started on. */
function forest(
  other: (x: number, y: number, z: number) => string | undefined = () => undefined,
  feet = 64,
) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const dug: string[] = [];
  world = landWorld(
    field((x, y, z) => {
      const special = other(x, y, z);
      if (special) return special;
      if (y > 64) return "air";
      if (y === 64) return (x + z) % 2 ? "leaf_litter" : "air";
      return y === 63 ? "grass_block" : y >= 59 ? "dirt" : "stone";
    }),
    [0.5, feet, 0.5],
  );
  const { bot } = world;
  const dig = bot.dig.bind(bot);
  bot.dig = (async (block: Parameters<typeof dig>[0]) => {
    dug.push(block.name);
    await dig(block);
  }) as typeof bot.dig;
  const ctx = { bot, body: { position: () => bot.entity.position } } as unknown as SkillContext;
  return { bot, ctx, dug };
}

it("reaches stone under the earth and can walk back up", async () => {
  const { bot, ctx, dug } = forest();
  const result = await digStairsTo(ctx, STONE);
  expect(result).toMatchObject({ success: true, data: { name: "stone" } });
  expect(dug.filter((name) => name === "stone")).toHaveLength(1);
  expect(world!.stats.longestFall).toBeLessThanOrEqual(1.3);
  const back = await navigationBackend().navigateToPosition(
    bot,
    { x: -2.5, y: 64, z: 0.5 },
    { range: 1, timeoutMs: 10_000 },
  );
  expect(back.success).toBe(true);
  expect(bot.entity.position.y).toBeGreaterThanOrEqual(64);
}, 40_000);

it.each([
  ["water", "water or lava"],
  ["lava", "water or lava"],
  ["oak_planks", "something is built here"],
])("digs nothing beside %s", async (name, why) => {
  const { ctx, dug } = forest((x, y, z) =>
    y === 63 && Math.max(Math.abs(x), Math.abs(z)) === 2 ? name : undefined,
  );
  const result = await digStairsTo(ctx, STONE);
  expect(result).toMatchObject({ success: false, code: "TARGET_UNREACHABLE" });
  expect(!result.success && result.error).toContain(why);
  expect(dug).toEqual([]);
});

it("does not dig what the citizen may not take", async () => {
  const { ctx, dug } = forest();
  const result = await digStairsTo({ ...ctx, authorizeGatherBlock: () => false }, STONE);
  expect(result).toMatchObject({ success: false, code: "TARGET_UNREACHABLE" });
  expect(dug).toEqual([]);
});

/** A shaft one block wide and `deep` blocks down, which no body can walk or jump out of. */
const shaft = (deep: number, wall?: string) => (x: number, y: number, z: number) =>
  x === 0 && z === 0 && y < 64 && y >= 64 - deep
    ? "air"
    : wall && y < 64 && y >= 64 - deep && Math.max(Math.abs(x), Math.abs(z)) === 1
      ? wall
      : undefined;

it("cuts its way out of a hole and can then walk away", async () => {
  const { bot, ctx, dug } = forest(shaft(5), 59);
  expect(holeAround(ctx)).toHaveLength(1);
  expect(await climbOutOfHole(ctx)).toMatchObject({ success: true });
  expect(holeAround(ctx)).toBeUndefined();
  expect(dug.length).toBeGreaterThan(5);
  const away = await navigationBackend().navigateToPosition(
    bot,
    { x: -12.5, y: 64, z: 0.5 },
    { range: 1, timeoutMs: 15_000 },
  );
  expect(away.success, JSON.stringify(away)).toBe(true);
}, 60_000);

it("digs nothing on open ground, and nothing that was built around it", async () => {
  const meadow = forest();
  expect(await climbOutOfHole(meadow.ctx)).toMatchObject({ success: true, data: { steps: 0 } });
  expect(meadow.dug).toEqual([]);
  world?.close();
  const cell = forest(shaft(5, "oak_planks"), 59);
  const result = await climbOutOfHole(cell.ctx);
  expect(!result.success && result.error).toContain("oak_planks is there");
  expect(cell.dug).toEqual([]);
});

it("stops when lava shows up beside the next cell while it digs", async () => {
  let lava = false;
  const { bot, ctx, dug } = forest();
  const blockAt = bot.blockAt.bind(bot);
  bot.blockAt = ((...args: Parameters<typeof blockAt>) => {
    const block = blockAt(...args);
    const { x, y, z } = args[0];
    return lava && block && x === 3 && y === 62 && z === 0 ? { ...block, name: "lava" } : block;
  }) as typeof bot.blockAt;
  const dig = bot.dig.bind(bot);
  bot.dig = (async (block: Parameters<typeof dig>[0]) => {
    await dig(block);
    // The first of the two cells of the second step.
    if (block.position.x === 2) lava = true;
  }) as typeof bot.dig;
  const result = await digStairsTo(ctx, STONE);
  expect(!result.success && result.error).toContain("water or lava");
  expect(dug).toEqual(["grass_block", "grass_block"]);
}, 20_000);
