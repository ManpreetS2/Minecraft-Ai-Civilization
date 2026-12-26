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

  /** `ceiling` at y=67 over the cells right before the step, or over its edge, but not 5 blocks to the side. */
  const lowStep = (from: number, to: number, ceiling: string, over: (x: number) => boolean) => {
    const open = snowyStep(to);
    const terrain: Terrain = (x, y, z) => {
      if (Math.abs(z) <= 4 && y === 67 && over(x)) return ceiling;
      if (from > 0 && x >= 0 && x < 4 && y === 64 && Math.abs(z) <= 4)
        return `snow[layers=${from}]`;
      return open(x, y, z);
    };
    return terrain;
  };
  const before = (x: number) => x >= 1 && x <= 3;
  const onEdge = (x: number) => x === 4;
  it.each<[string, number, number, (x: number) => boolean, boolean]>([
    ["stone", 0, 3, before, false],
    ["stone", 0, 3, onEdge, false],
    ["stone", 2, 4, before, false],
    ["oak_slab[type=bottom]", 0, 3, before, false],
    ["oak_trapdoor[half=bottom,open=false]", 0, 3, before, false],
    ["oak_slab[type=top]", 0, 3, before, true],
    ["oak_trapdoor[half=top,open=false]", 0, 3, before, true],
    ["oak_trapdoor[facing=north,open=true]", 0, 3, before, true],
    ["stone", 0, 2, before, true],
    ["stone", 0, 1, before, true],
  ])(
    "under a low ceiling of %s, from %i layers of snow to a step up with %i (%o), straight on: %s",
    async (ceiling, from, to, over, straight) => {
      const start: Spot = [0.5, 64 + Math.max(0, from - 1) / 8, 0.5];
      const { result, side } = await trip(lowStep(from, to, ceiling, over), start, [9, 65, 0]);
      expect(result).toMatchObject({ success: true });
      if (straight) expect(side).toBeLessThan(2);
      else expect(side).toBeGreaterThan(4);
    },
    20_000,
  );

  const layersOf = (layers: number) => `snow[layers=${layers}]`;
  const shut = (block: string, step: number) =>
    corridor((x, y) => {
      if (x === 3 && y === 64) return block;
      if (x === 3 && y === 65 && block.includes("half=lower"))
        return block.replace("lower", "upper");
      if (x < 4) return undefined;
      return y < 64 + step ? "stone" : y === 64 + step ? layersOf(3) : undefined;
    });
  it.each<[string, Terrain, number, number]>([
    [
      "snow of 2 layers, then of 1",
      corridor((x, y) => (y === 64 ? layersOf(x < 4 ? 2 : 1) : undefined)),
      64.125,
      64,
    ],
    [
      "uneven snow",
      corridor((x, y) => (y === 64 ? layersOf((((((x + 8) * 5) % 8) + 8) % 4) + 1) : undefined)),
      64,
      64,
    ],
    ["a gate before snow", shut("oak_fence_gate[facing=east,open=false]", 0), 64, 64],
    ["a gate before a snowy step", shut("oak_fence_gate[facing=east,open=false]", 1), 64, 65],
    ["a door before snow", shut("oak_door[facing=west,half=lower,open=false]", 0), 64, 64],
    ["a door before a snowy step", shut("oak_door[facing=west,half=lower,open=false]", 1), 64, 65],
  ])(
    "what the body leaves does not stop it: %s",
    async (_name, terrain, from, to) => {
      const { result } = await trip(terrain, [0.5, from, 0.5], [9, to, 0]);
      expect(result).toMatchObject({ success: true });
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

/** Random snow, steps, gates and low ceilings around the body. */
function snowyPlace(random: () => number): Map<string, string> {
  const cells = new Map<string, string>();
  const ceilings = [
    "stone",
    "oak_slab[type=bottom]",
    "oak_slab[type=top]",
    "oak_trapdoor[open=true]",
  ];
  for (let x = -4; x <= 4; x += 1)
    for (let z = -4; z <= 4; z += 1) {
      const ground = random() < 0.5 ? 64 : 65;
      for (let y = 60; y < ground; y += 1) cells.set(`${x},${y},${z}`, "stone");
      const kind = random();
      if (kind < 0.8)
        cells.set(`${x},${ground},${z}`, `snow[layers=${1 + Math.floor(random() * 8)}]`);
      else if (kind < 0.88) cells.set(`${x},${ground},${z}`, "oak_fence_gate[open=true]");
      if (random() < 0.4) {
        const height = 66 + Math.floor(random() * 2);
        cells.set(`${x},${height},${z}`, ceilings[Math.floor(random() * ceilings.length)]!);
      }
    }
  return cells;
}

it("snow changes no move but a jump that is too high, or barely high enough under a ceiling", () => {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  type Cell = { x: number; y: number; z: number };
  const seen = { same: 0, jumped: 0, lowCeiling: 0, tooHigh: 0 };
  for (let round = 0; round < 250; round += 1) {
    const cells = snowyPlace(random);
    /** The same place with snow of one layer in every cell but the one the body is in, which stops nobody. */
    const thin = new Map([...cells].map(([key, b]) => [key, b.startsWith("snow") ? "snow" : b]));
    const nodes: Cell[] = [];
    for (let x = -2; x <= 2; x += 1)
      for (let z = -2; z <= 2; z += 1)
        nodes.push({
          x,
          y: cells.has(`${x},64,${z}`) && cells.get(`${x},64,${z}`) === "stone" ? 65 : 64,
          z,
        });
    const movesIn = (place: Map<string, string>) => {
      const { bot, close } = landWorld((x, y, z) => place.get(`${x},${y},${z}`) ?? "air", START);
      const { movements } = configureMovements(bot) as unknown as {
        movements: { getNeighbors(node: object): Cell[] };
      };
      const found = nodes.map((node) =>
        movements
          .getNeighbors({ ...node, remainingBlocks: 0, cost: 0, toBreak: [], toPlace: [] })
          .map(({ x, y, z }) => `${x},${y},${z}`),
      );
      close();
      return found;
    };
    const planned = movesIn(cells);
    const expected = movesIn(thin);
    const feet = ({ x, y, z }: Cell) => {
      const layers = /layers=(\d)/.exec(cells.get(`${x},${y},${z}`) ?? "")?.[1];
      return y + (layers ? (Number(layers) - 1) / 8 : 0);
    };
    nodes.forEach((from, i) => {
      for (const move of planned[i]!) expect(expected[i]).toContain(move);
      for (const move of expected[i]!) {
        const [x, y, z] = move.split(",").map(Number) as [number, number, number];
        const rise =
          y >= from.y && cells.get(move)?.startsWith("snow") ? feet({ x, y, z }) - feet(from) : 0;
        const isPlanned = planned[i]!.includes(move);
        if (rise > 1.25) {
          expect(isPlanned).toBe(false);
          seen.tooHigh += 1;
        } else if (rise > 1.2) {
          seen[isPlanned ? "jumped" : "lowCeiling"] += 1;
        } else {
          expect(isPlanned).toBe(true);
          seen.same += 1;
        }
      }
    });
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(20);
  expect(seen.same).toBeGreaterThan(5_000);
}, 60_000);
