/** Ladders and vines on a trip, with the installed physics and 1.21.11 blocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moveToPosition } from "./pathing.js";
import { field, landWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];

async function trip(terrain: Terrain, from: Spot, to: Spot) {
  const world = landWorld(terrain, from);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const target = { x: to[0], y: to[1], z: to[2] };
  let climbed = 0;
  let before = from[1];
  world.bot.on("physicsTick", () => {
    const { y } = world.bot.entity.position;
    climbed += Math.max(0, y - before);
    before = y;
  });
  const result = await moveToPosition(world.bot, target, { range: 1, timeoutMs: 15_000 });
  world.close();
  return { result, climbed, ...world.stats };
}

const OUTSIDE: Spot = [0.5, 64, 0.5];

describe.concurrent("climbing", () => {
  const cliff = (climb: string): Terrain =>
    field((x, y, z) => {
      if (x === 4 && z === 0 && y >= 64 && y <= 68) return climb;
      return x >= 5 && y < 69 ? "stone" : undefined;
    });
  it.each(["ladder[facing=west]", "vine[east=true]"])(
    "up and down %s",
    async (climb) => {
      expect((await trip(cliff(climb), OUTSIDE, [8, 69, 0])).result).toMatchObject({
        success: true,
      });
      const down = await trip(cliff(climb), [7.5, 69, 0.5], [0, 64, 0]);
      expect(down.result).toMatchObject({ success: true });
      expect(down.longestFall).toBeLessThan(3);
    },
    40_000,
  );

  it.each([7.2, 7.4, 7.6, 7.8])(
    "does not climb back up a ladder on the way down, from x %f",
    async (x) => {
      const down = await trip(cliff("ladder[facing=west]"), [x, 69, 0.5], [0, 64, 0]);
      expect(down.result).toMatchObject({ success: true });
      expect(down.climbed).toBeLessThan(0.5);
    },
    20_000,
  );
});
