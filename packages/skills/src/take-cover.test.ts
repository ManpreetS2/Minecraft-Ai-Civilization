/** A night without a house, on Mineflayer's own physics: down into the ground, closed overhead, and out again. */
import { afterEach, expect, it, vi } from "vitest";
import type { Vec3 } from "vec3";
import { closedIn, inOpenHole } from "@civ/minecraft-adapter";
import { field, landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import type { SkillContext } from "./context.js";
import { climbOutOfHole, holeAround } from "./dig-stairs.js";
import { takeCover } from "./take-cover.js";

type Cell = (x: number, y: number, z: number) => string | undefined;
let world: LandWorld | undefined;
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

/** Grass on earth on stone. What is dug is held, as the server gives it. */
function meadow(other: Cell = () => undefined, at: [number, number, number] = [0.5, 64, 0.5]) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  world = landWorld(
    field((x, y, z) => {
      const special = other(x, y, z);
      if (special) return special;
      return y > 63 ? "air" : y === 63 ? "grass_block" : y >= 59 ? "dirt" : "stone";
    }),
    at,
  );
  const { bot } = world;
  const held = new Map<string, number>();
  const dug: string[] = [];
  const drops: Record<string, string> = { grass_block: "dirt", stone: "cobblestone" };
  const dig = bot.dig.bind(bot);
  let hand = "";
  Object.assign(bot, {
    inventory: { slots: [], items: () => [...held].map(([name, count]) => ({ name, count })) },
    async equip(item: { name: string }) {
      hand = item.name;
    },
    async placeBlock(support: { position: Vec3 }, face: Vec3) {
      const { x, y, z } = support.position.plus(face);
      held.set(hand, held.get(hand)! - 1);
      if (!held.get(hand)) held.delete(hand);
      world!.set(x, y, z, hand);
    },
    async dig(block: Parameters<typeof dig>[0]) {
      dug.push(block.name);
      const item = drops[block.name] ?? block.name;
      await dig(block);
      held.set(item, (held.get(item) ?? 0) + 1);
    },
  });
  const ctx = { bot, body: { position: () => bot.entity.position } } as unknown as SkillContext;
  return { bot, ctx, dug, held };
}

it.each([
  ["the middle of a block", 0.5],
  ["the edge of a block", 0.05],
])(
  "digs in from %s, is closed in, and gets out again",
  async (_where, x) => {
    const { bot, ctx, dug } = meadow(undefined, [x, 64, 0.5]);
    expect(closedIn(bot)).toBe(false);
    expect(await takeCover(ctx)).toMatchObject({ success: true, data: { cover: "dirt" } });
    expect(closedIn(bot)).toBe(true);
    expect(dug).toHaveLength(3);
    expect(world!.stats.longestFall).toBeLessThanOrEqual(1.3);
    // Asked again it has nothing to do.
    expect(await takeCover(ctx)).toMatchObject({ success: true });
    expect(dug).toHaveLength(3);
    expect(await climbOutOfHole(ctx)).toMatchObject({ success: true });
    expect(holeAround(ctx)).toBeUndefined();
  },
  60_000,
);

it("opens its own lid of cobblestone again", async () => {
  const { bot, ctx } = meadow((_x, y) => (y <= 63 ? "stone" : undefined));
  expect(await takeCover(ctx)).toMatchObject({ success: true, data: { cover: "cobblestone" } });
  expect(closedIn(bot)).toBe(true);
  expect(await climbOutOfHole(ctx)).toMatchObject({ success: true });
  expect(holeAround(ctx)).toBeUndefined();
}, 60_000);

it.each<[string, Cell, string]>([
  ["water under it", (_x, y) => (y === 62 ? "water" : undefined), "water or lava"],
  ["planks under it", (_x, y) => (y === 63 ? "oak_planks" : undefined), "oak_planks is there"],
  ["a cave under it", (_x, y) => (y === 62 || y === 61 ? "air" : undefined), "a hole is below"],
])("digs nothing with %s", async (_name, other, why) => {
  const { ctx, dug } = meadow(other);
  const result = await takeCover(ctx);
  expect(!result.success && result.error).toContain(why);
  expect(dug).toEqual([]);
});

it("steps off its own wall to ground it can dig", async () => {
  const { bot, ctx } = meadow(
    (x, y, z) => (y === 64 && z === 0 && x >= 0 ? "oak_planks" : undefined),
    [0.5, 65, 0.5],
  );
  expect(await takeCover(ctx)).toMatchObject({ success: true });
  expect(closedIn(bot)).toBe(true);
  expect(bot.blockAt(bot.entity.position.offset(0, 0, 0).floored().offset(0, 2, 0))?.name).toBe(
    "dirt",
  );
}, 30_000);

it.each([0.2, -0.25])(
  "still gets down when a hit pushes it %s to the edge",
  async (push) => {
    const { bot, ctx } = meadow();
    const dig = bot.dig.bind(bot);
    let hits = 0;
    bot.dig = async (block: Parameters<typeof dig>[0]) => {
      if (hits++ === 0) world!.push(push, 0, 0);
      await dig(block);
    };
    expect(await takeCover(ctx)).toMatchObject({ success: true });
    expect(closedIn(bot)).toBe(true);
  },
  30_000,
);

it("closes the hole it stands in at once", async () => {
  const { bot, ctx, dug, held } = meadow(
    (x, y, z) => (x === 0 && z === 0 && y >= 61 && y <= 63 ? "air" : undefined),
    [0.3, 61, 0.6],
  );
  held.set("dirt", 1);
  expect(inOpenHole(bot)).toBe(true);
  expect(await takeCover(ctx)).toMatchObject({ success: true });
  expect(dug).toEqual([]);
  expect(closedIn(bot)).toBe(true);
  expect(inOpenHole(bot)).toBe(false);
}, 30_000);

it("goes deeper past an open side", async () => {
  const { bot, ctx, dug } = meadow((x, y, z) =>
    x === 1 && z === 0 && y === 62 ? "air" : undefined,
  );
  expect(await takeCover(ctx)).toMatchObject({ success: true });
  expect(closedIn(bot)).toBe(true);
  expect(dug).toHaveLength(4);
}, 30_000);

it("stops when told to, and leaves what is not the citizen's", async () => {
  const { ctx, dug } = meadow();
  const refused = await takeCover({ ...ctx, authorizeGatherBlock: () => false });
  expect(!refused.success && refused.error).toContain("not yours");
  const stop = new AbortController();
  stop.abort();
  expect(await takeCover({ ...ctx, signal: stop.signal })).toMatchObject({ code: "CANCELLED" });
  expect(dug).toEqual([]);
});

it("digs beside a door, never under it nor before it", async () => {
  const { bot, ctx } = meadow((x, y, z) =>
    x === 1 && z === 0 && (y === 64 || y === 65) ? "oak_door" : undefined,
  );
  expect(await takeCover(ctx)).toMatchObject({ success: true });
  expect(closedIn(bot)).toBe(true);
  const { x, z } = bot.entity.position;
  expect(Math.abs(Math.floor(x) - 1) + Math.abs(Math.floor(z))).toBeGreaterThan(1);
}, 30_000);
