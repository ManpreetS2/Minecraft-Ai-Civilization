/**
 * #115: a trip is checked against the cells of the route it really walks, not the ground straight ahead.
 * Every drop, lava and deep-water case that was refused on the route itself has to stay refused.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { moveToPosition } from "./pathing.js";
import { corridor, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];
const START: Spot = [0.5, 64, 0.5];

async function trip(terrain: Terrain, from: Spot, to: Spot, start?: (world: LandWorld) => void) {
  const world = landWorld(terrain, from);
  await new Promise((resolve) => setTimeout(resolve, 150));
  start?.(world);
  let overDrop = 0;
  world.bot.on("physicsTick", () => {
    if (cellIsUnsafeToEnter(world.bot, world.bot.entity.position)) overDrop += 1;
  });
  const target = { x: to[0], y: to[1], z: to[2] };
  const result = await moveToPosition(world.bot, target, { range: 1, timeoutMs: 15_000 });
  world.close();
  return { result, overDrop, ...world.stats };
}

/** Solid ground up to y=64 where `walkable`, and nothing but a deep drop everywhere else. */
const island =
  (walkable: (x: number, z: number) => boolean): Terrain =>
  (x, y, z) =>
    y < (walkable(x, z) ? 64 : 40) ? "stone" : "air";

describe.concurrent("a safe route beside a drop is walked", () => {
  const between = (v: number, low: number, high: number) => v >= low && v <= high;
  const cases: Array<[string, Terrain, Spot, Spot]> = [
    ["a ledge one block wide", island((_x, z) => z === 0), START, [10, 64, 0]],
    [
      "a ledge that turns corners",
      island(
        (x, z) =>
          (z === 0 && between(x, 0, 8)) ||
          (x === 8 && between(z, 0, 8)) ||
          (z === 8 && between(x, 8, 16)),
      ),
      START,
      [16, 64, 8],
    ],
    ["a slanting ridge", island((x, z) => x >= 0 && Math.abs(x - z) <= 1), START, [8, 64, 8]],
    [
      "steps down at the side of a five-block cliff",
      (x, y, z) => {
        const steps = x >= 1 && x <= 5 && z === 4 ? 69 - x : undefined;
        return y < (steps ?? (x <= 0 ? 69 : 64)) ? "stone" : "air";
      },
      [0.5, 69, 0.5],
      [10, 64, 0],
    ],
  ];
  it.each(cases)(
    "%s",
    async (_name, terrain, from, to) => {
      const { result, overDrop, longestFall } = await trip(terrain, from, to);
      expect(result).toMatchObject({ success: true });
      expect(overDrop).toBe(0);
      expect(longestFall).toBeLessThanOrEqual(1.01);
    },
    20_000,
  );
});

const crack = (depth: number) =>
  corridor((x, y) => (x === 6 && y < 64 && y >= 64 - depth ? "air" : undefined));
const REFUSED: Array<[string, Terrain, number]> = [
  [
    "a drop of two blocks",
    corridor((x, y) => (x >= 6 && y >= 62 && y < 64 ? "air" : undefined)),
    62,
  ],
  [
    "a drop of five blocks",
    corridor((x, y) => (x >= 6 && y >= 59 && y < 64 ? "air" : undefined)),
    59,
  ],
  ["a jump over a crack two deep", crack(2), 64],
  ["a jump over a deep crack", crack(20), 64],
  ["lava across the way", corridor((x, y) => (x === 6 && y === 63 ? "lava" : undefined)), 64],
  [
    "lava to jump down over",
    corridor((x, y) => (x === 6 && y === 62 ? "lava" : x === 6 && y === 63 ? "air" : undefined)),
    64,
  ],
  [
    "a way of magma",
    corridor((x, y) => (x >= 6 && x <= 9 && y === 63 ? "magma_block" : undefined)),
    64,
  ],
  [
    "deep water two blocks down",
    corridor((x, y) => (x >= 6 && y < 64 && y > 50 ? (y < 62 ? "water" : "air") : undefined)),
    61,
  ],
];

describe.concurrent("still refused when it is the only way", () => {
  it.each(REFUSED)(
    "%s",
    async (_name, terrain, goalY) => {
      const { result, touched, lowest, overDrop } = await trip(terrain, START, [14, goalY, 0]);
      expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
      expect([...touched]).toEqual([]);
      expect(lowest).toBe(64);
      expect(overDrop).toBe(0);
    },
    20_000,
  );

  it.each(REFUSED)(
    "%s, also right in front of the body",
    async (_name, terrain, goalY) => {
      const { result, touched, lowest } = await trip(terrain, [5.5, 64, 0.5], [14, goalY, 0]);
      expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
      expect([...touched]).toEqual([]);
      expect(lowest).toBe(64);
    },
    20_000,
  );
});

describe.concurrent("still refused when things change on the way", () => {
  const dig = (world: LandWorld, x: number) => {
    for (let y = 63; y > 45; y -= 1) world.set(x, y, 0, "air");
  };
  it.each<[string, (world: LandWorld) => void]>([
    ["the floor ahead falls away", (world) => dig(world, 9)],
    ["lava runs across the way", (world) => world.set(9, 63, 0, "lava")],
  ])(
    "%s",
    async (_name, change) => {
      const { result, touched, lowest } = await trip(
        corridor(() => undefined),
        START,
        [16, 64, 0],
        (world) => setTimeout(() => change(world), 700),
      );
      expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
      expect([...touched]).toEqual([]);
      expect(lowest).toBe(64);
    },
    20_000,
  );

  it.each([0.8, 0.9, 1, 1.1])(
    "a body knocked across a pit at %s goes back round it, not over it",
    async (speed) => {
      const pit = (x: number, z: number) => x >= 3 && x <= 10 && z >= 1 && z <= 2;
      const { result, lowest } = await trip(
        island((x, z) => z >= -1 && z <= 8 && !pit(x, z)),
        START,
        [16, 64, 0],
        (world) => {
          const knock = () => {
            if (world.bot.entity.position.x < 3.2) return;
            world.bot.removeListener("physicsTick", knock);
            world.push(0, 0.4, speed);
          };
          world.bot.on("physicsTick", knock);
        },
      );
      expect(lowest).toBe(64);
      expect(result).toMatchObject({ success: true });
    },
    20_000,
  );
});
