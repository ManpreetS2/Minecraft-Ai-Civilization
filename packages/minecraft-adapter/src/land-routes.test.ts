/** Walking on land with the installed physics and pathfinder, on 1.21.11 blocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { configureMovements, moveToPosition } from "./pathing.js";
import { corridor, field, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];

async function trip(terrain: Terrain, from: Spot, to: Spot, start?: (world: LandWorld) => void) {
  const world = landWorld(terrain, from);
  await new Promise((resolve) => setTimeout(resolve, 150));
  start?.(world);
  let side = 0;
  world.bot.on("physicsTick", () => {
    side = Math.max(side, Math.abs(world.bot.entity.position.z));
  });
  const target = { x: to[0], y: to[1], z: to[2] };
  const result = await moveToPosition(world.bot, target, { range: 1, timeoutMs: 15_000 });
  world.close();
  return { result, side, ...world.stats };
}

const START: Spot = [0.5, 64, 0.5];

describe.concurrent("a trip gets past what is in the way", () => {
  const down = (x: number) => 69 - Math.max(0, Math.min(5, x - 1));
  const cases: Array<[string, Terrain, Spot, Spot]> = [
    [
      "one step down",
      corridor((x, y) => (x >= 3 && y === 63 ? "air" : undefined)),
      START,
      [8, 63, 0],
    ],
    [
      "a flight of steps down",
      corridor((x, y) => (y < down(x) ? "stone" : "air")),
      [0.5, 69, 0.5],
      [9, 64, 0],
    ],
    [
      "two steps down, to the foot of them",
      corridor((x, y) => (y < 64 - Math.max(0, Math.min(2, x)) ? "stone" : "air")),
      [-3.5, 64, 0.5],
      [2, 62, 0],
    ],
    [
      "stair blocks down",
      corridor((x, y) => {
        if (x >= 2 && x <= 5 && y === 69 - x) return "oak_stairs[facing=west]";
        return y < Math.max(64, Math.min(69, 70 - x)) ? "stone" : "air";
      }),
      [0.5, 69, 0.5],
      [9, 64, 0],
    ],
    [
      "slabs, up and down again",
      corridor((x, y) => (y === 64 && x >= 2 && x <= 5 ? "oak_slab[type=bottom]" : undefined)),
      START,
      [9, 64, 0],
    ],
  ];
  it.each(cases)(
    "%s",
    async (_name, terrain, from, to) => {
      const { result, longestFall } = await trip(terrain, from, to);
      expect(result).toMatchObject({ success: true });
      expect(longestFall).toBeLessThanOrEqual(1.01);
    },
    20_000,
  );

  it("a block of sand that falls in the way", async () => {
    const { result } = await trip(
      corridor(() => undefined),
      START,
      [12, 64, 0],
      (world) => {
        setTimeout(() => world.set(7, 64, 0, "sand"), 500);
      },
    );
    expect(result).toMatchObject({ success: true });
  }, 20_000);
});

describe.concurrent("a trip goes round what would hurt", () => {
  const patch = (block: string, y: number, x0 = 6, x1 = 7, side = 2): Terrain =>
    field((x, py, z) =>
      x >= x0 && x <= x1 && Math.abs(z) <= side && py === y ? block : undefined,
    );
  const cases: Array<[string, Terrain]> = [
    ["a row of campfires", patch("campfire[lit=true]", 64, 6, 6)],
    ["fire", patch("fire", 64)],
    [
      "a cactus",
      field((x, y, z) => (x === 4 && z === 0 && (y === 64 || y === 65) ? "cactus" : undefined)),
    ],
  ];
  it.each(cases)(
    "%s",
    async (_name, terrain) => {
      const { result, touched, lowest } = await trip(terrain, START, [15, 64, 0]);
      expect(result).toMatchObject({ success: true });
      expect([...touched]).toEqual([]);
      expect(lowest).toBeGreaterThanOrEqual(63.9);
    },
    20_000,
  );

  /** A step up of one block, `layers` of snow on it in the middle, and none 5 blocks to the side. */
  const snowyStep =
    (layers: number): Terrain =>
    (x, y, z) => {
      if (x >= 4 && y === 65 && Math.abs(z) <= 4) return `snow[layers=${layers}]`;
      return y < (x >= 4 ? 65 : 64) ? "stone" : "air";
    };
  it.each([4, 5, 8])(
    "a step up that %i layers of snow make too high to jump",
    async (layers) => {
      const { result } = await trip(snowyStep(layers), START, [9, 65, 0]);
      expect(result).toMatchObject({ success: true });
    },
    20_000,
  );
  it("but still jumps up onto a step with 2 layers of snow", async () => {
    const { result, side } = await trip(snowyStep(2), START, [9, 65, 0]);
    expect(result).toMatchObject({ success: true });
    expect(side).toBeLessThan(2);
  }, 20_000);

  /** Each layer after the first is an eighth of a block, and a jump reaches one block and a quarter. */
  it.each([
    [0, 3, true],
    [0, 4, false],
    [1, 3, true],
    [1, 4, false],
    [2, 4, true],
    [2, 5, false],
    [5, 7, true],
    [5, 8, false],
  ])(
    "with no way round, from %i layers of snow to a step up with %i: %s",
    async (from, to, jumps) => {
      const terrain = corridor((x, y) => {
        if (x >= 4) return y === 64 ? "stone" : y === 65 ? `snow[layers=${to}]` : undefined;
        return from > 0 && y === 64 ? `snow[layers=${from}]` : undefined;
      });
      const start: Spot = [0.5, 64 + Math.max(0, from - 1) / 8, 0.5];
      const { result } = await trip(terrain, start, [9, 65, 0]);
      expect(result.success).toBe(jumps);
    },
    20_000,
  );

  /** `ceiling` at y=67 in front of the step and over it, but not 5 blocks to the side. */
  const lowStep = (from: number, to: number, ceiling: string): Terrain => {
    const open = snowyStep(to);
    return (x, y, z) => {
      if (Math.abs(z) > 4 || x > 6) return open(x, y, z);
      if (y === 67 && x >= 1) return ceiling;
      if (from > 0 && x >= 0 && x < 4 && y === 64) return `snow[layers=${from}]`;
      return open(x, y, z);
    };
  };
  it.each<[string, number, number, boolean]>([
    ["stone", 0, 3, false],
    ["stone", 2, 4, false],
    ["oak_slab[type=bottom]", 0, 3, false],
    ["oak_trapdoor[half=bottom,open=false]", 0, 3, false],
    ["oak_slab[type=top]", 0, 3, true],
    ["oak_trapdoor[half=top,open=false]", 0, 3, true],
    ["oak_trapdoor[facing=north,open=true]", 0, 3, true],
    ["stone", 0, 2, true],
    ["stone", 0, 1, true],
  ])(
    "under a low ceiling of %s, from %i layers of snow to a step up with %i, straight on: %s",
    async (ceiling, from, to, straight) => {
      const start: Spot = [0.5, 64 + Math.max(0, from - 1) / 8, 0.5];
      const { result, side } = await trip(lowStep(from, to, ceiling), start, [9, 65, 0]);
      expect(result).toMatchObject({ success: true });
      if (straight) expect(side).toBeLessThan(2);
      else expect(side).toBeGreaterThan(4);
    },
    20_000,
  );

  it("stops short of lava that fills the only way, and says so", async () => {
    const lava = corridor((x, y) => (x === 8 && y === 63 ? "lava" : undefined));
    const { result, touched, lowest } = await trip(lava, START, [16, 64, 0]);
    expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    expect([...touched]).toEqual([]);
    expect(lowest).toBe(64);
  }, 20_000);
});

describe("planned routes on random ground", () => {
  it("never enter, or jump over, a cell the trip would be stopped at", () => {
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let routes = 0;
    for (let round = 0; round < 20; round += 1) {
      const columns = new Map<string, { height: number; top: string }>();
      const column = (x: number, z: number) => {
        const key = `${x},${z}`;
        let found = columns.get(key);
        if (!found) {
          const kind = random();
          const top =
            kind < 0.06 ? "lava" : kind < 0.1 ? "magma_block" : kind < 0.16 ? "water" : "stone";
          const pit = random() < 0.1;
          found = { height: pit ? 58 : 63 + Math.floor(random() * 2.4), top };
          columns.set(key, found);
        }
        return found;
      };
      const terrain: Terrain = (x, y, z) => {
        if (x === 0 && z === 0) return y < 64 ? "stone" : "air";
        const { height, top } = column(x, z);
        return y < height - 1 ? "stone" : y === height - 1 ? top : "air";
      };
      const { bot, close } = landWorld(terrain, START);
      const pathfinder = configureMovements(bot) as unknown as {
        movements: never;
        tickTimeout: number;
        getPathTo(
          movements: never,
          goal: unknown,
          timeout: number,
        ): { path: Array<{ x: number; y: number; z: number }> };
      };
      pathfinder.tickTimeout = 500;
      const goal = {
        heuristic: (n: { x: number; z: number }) => Math.abs(12 - n.x) + Math.abs(n.z),
        isEnd: (n: { x: number; z: number }) => n.x === 12 && n.z === 0,
        hasChanged: () => false,
        isValid: () => true,
      };
      const { path } = pathfinder.getPathTo(pathfinder.movements, goal, 500);
      close();
      if (path.length > 0) routes += 1;
      let from = { x: 0, y: 64, z: 0 };
      for (const node of path) {
        const to = { x: Math.floor(node.x), y: Math.floor(node.y), z: Math.floor(node.z) };
        expect(cellIsUnsafeToEnter(bot, to)).toBe(false);
        const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.z - from.z));
        for (let step = 1; step < steps; step += 1) {
          const x = from.x + ((to.x - from.x) / steps) * step;
          const z = from.z + ((to.z - from.z) / steps) * step;
          expect(cellIsUnsafeToEnter(bot, { x, y: from.y, z })).toBe(false);
        }
        from = to;
      }
    }
    expect(routes).toBeGreaterThan(12);
  }, 60_000);
});
