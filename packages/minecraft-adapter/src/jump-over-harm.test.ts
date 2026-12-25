/**
 * A walk used to jump over lava, deep water and deep holes; the hazard check then saw the body over them in the air and
 * let go of the keys, which dropped it in. Run on Mineflayer's own physics and pathfinder.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { navigationBackend } from "./navigation.js";
import { realPhysicsBody, type BlockNameAt } from "./testing/real-physics.js";

let stop = () => undefined as void;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.useFakeTimers();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Walks from x = -5 to x = 6 over grass at y 62, with `nameAt` for what is different. */
async function walk(nameAt: (x: number, y: number, z: number) => string | undefined) {
  // Walled in, so that a search with no way through comes to an end.
  const world: BlockNameAt = (x, y, z) =>
    Math.max(Math.abs(x), Math.abs(z)) > 9
      ? "stone"
      : (nameAt(x, y, z) ?? (y <= 62 ? "grass_block" : "air"));
  const { bot, stop: end } = realPhysicsBody(world, { x: -5.5, y: 63, z: 0.5 });
  stop = end;
  const inside = new Set<string>();
  let lowest = Infinity;
  bot.on("physicsTick", () => {
    lowest = Math.min(lowest, bot.entity.position.y);
    for (const dx of [-0.299, 0.299])
      for (const dz of [-0.299, 0.299])
        for (const dy of [0.001, 1])
          inside.add(bot.blockAt(bot.entity.position.offset(dx, dy, dz))!.name);
  });
  const going = navigationBackend().navigateToPosition(
    bot,
    { x: 6, y: 63, z: 0 },
    { range: 1, timeoutMs: 20_000 },
  );
  await vi.advanceTimersByTimeAsync(24_000);
  return { result: await going, lowest, inside: [...inside] };
}

const HARMS: Array<[string, number, string]> = [
  ["a lava block", 1, "lava"],
  ["a campfire", 1, "campfire"],
  ["magma", 1, "magma_block"],
  ["water two deep", 2, "water"],
  ["a hole two deep", 2, "air"],
  ["a hole twenty deep", 20, "air"],
];

it.each(HARMS)("walks around %s set in the ground", async (_name, depth, block) => {
  const { result, lowest, inside } = await walk((x, y, z) =>
    x === 0 && z === 0 && y <= 62 && y > 62 - depth ? block : undefined,
  );
  expect(result).toMatchObject({ success: true });
  expect(lowest).toBeGreaterThan(62.9);
  if (block !== "air") expect(inside).not.toContain(block);
});

it.each(HARMS.filter(([, , block]) => block !== "water"))(
  "does not fall in where %s bars the whole way",
  async (_name, depth, block) => {
    const { result, lowest } = await walk((x, y) => {
      if (x === 0 && y <= 62 && y > 62 - depth) return block;
      return undefined;
    });
    expect(result.success).toBe(false);
    expect(lowest).toBeGreaterThan(62.9);
  },
);

it("keeps clear of the corner when it walks around lava", async () => {
  const { result, inside } = await walk((x, y, z) =>
    x === 0 && Math.abs(z) <= 6 && y === 63 ? "lava" : undefined,
  );
  expect(result).toMatchObject({ success: true });
  expect(inside).not.toContain("lava");
});

it.each(["powder_snow", "sweet_berry_bush", "wither_rose"])("walks around %s", async (block) => {
  const { result, inside } = await walk((x, y, z) =>
    x === 0 && z === 0 && y === 63 ? block : undefined,
  );
  expect(result).toMatchObject({ success: true });
  expect(inside).not.toContain(block);
});

it("still steps through a shallow dip", async () => {
  const { result } = await walk((x, y) => (x === 0 && y === 62 ? "air" : undefined));
  expect(result).toMatchObject({ success: true });
});
