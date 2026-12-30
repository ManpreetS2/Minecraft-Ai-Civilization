/** On its way out of lava the body steps only where it stands, and falls only when nothing else is left. */
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLavaReflex, type LavaEscape } from "./lava-reflex.js";
import { installModernMovement } from "./movement-sync.js";
import { installSurfaceReflex } from "./surface-reflex.js";
import { field, landWorld, type Terrain } from "./testing/land-world.js";
import { lavaServer } from "./testing/lava-server.js";

// A clock of its own, as in lava-settle.test.ts.
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Spot = [number, number, number];

async function flee(terrain: Terrain, at: Spot, source: Spot, nether = false, delay = 0) {
  const world = landWorld(terrain, at);
  installModernMovement(world.bot);
  installSurfaceReflex(world.bot);
  const escapes: LavaEscape[] = [];
  installLavaReflex(world.bot, (one) => escapes.push(one));
  const lava = lavaServer(world, { nether });
  await vi.advanceTimersByTimeAsync(500 + delay);
  lava.put(...source, "lava");
  await vi.advanceTimersByTimeAsync(9_000);
  lava.stop();
  world.close();
  const { x, y, z } = world.bot.entity.position;
  return { x, y, z, lava, escapes, stats: world.stats };
}

const SIDES = ["north", "south", "east", "west"];
const TRAPDOORS = SIDES.map((side) => `oak_trapdoor[facing=${side},half=bottom,open=true]`);
const LADDERS = SIDES.map((side) => `ladder[facing=${side}]`);
/** A shaft with its lid or first rung at y=63. */
const shaft = (block: string, y: number, bottom: number) =>
  y === 63 || (y >= bottom && block.startsWith("ladder")) ? block : y >= bottom ? "air" : "stone";

it.each([...TRAPDOORS, ...LADDERS])("goes round a shaft with %s", async (block) => {
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    // The shafts lie straight ahead and beside that, away from the lava. Only behind one corner is there floor.
    const terrain = field((x, y, z) => {
      const ahead = x * dx + z * dz;
      const aside = x * dz - z * dx;
      return ahead === 1 && aside <= 0 && y < 64 ? shaft(block, y, 44) : undefined;
    });
    const t = await flee(terrain, [0.5, 64, 0.5], [-2 * dx, 64, -2 * dz]);
    expect.soft(t.lava.burned, `towards ${dx} ${dz}`).toBe(0);
    expect.soft(t.stats.lowest, `towards ${dx} ${dz}`).toBeGreaterThan(63);
    expect.soft(t.escapes.at(-1)?.result).toBe("safe");
  }
});

it.each(TRAPDOORS)("does not cross the shaft at whose edge it stands: %s", async (block) => {
  const edges: [x: number, z: number][] = [
    [0.12, 0.5],
    [0.88, 0.5],
    [0.5, 0.12],
    [0.5, 0.88],
  ];
  for (const [x, z] of edges) {
    const terrain = field((bx, y, bz) =>
      bx === 0 && bz === 0 && y < 64 ? shaft(block, y, 44) : undefined,
    );
    const side = (v: number) => (v < 0.2 ? -3 : v > 0.8 ? 3 : 0);
    const t = await flee(terrain, [x, 64, z], [side(x), 64, side(z)]);
    expect.soft(t.lava.burned, `from ${x} ${z}`).toBe(0);
    expect.soft(t.stats.lowest, `from ${x} ${z}`).toBeGreaterThan(63);
  }
});

/** A passage from x=0 to x=8, with this floor from x=1 to x=3. */
const passage =
  (floor: (y: number) => string | undefined): Terrain =>
  (x, y, z) => {
    if (z !== 0 || x < -3 || x > 8) return y < 72 ? "stone" : "air";
    return (x >= 1 && x <= 3 ? floor(y) : undefined) ?? (y < 64 ? "stone" : "air");
  };

it.each([
  "oak_slab",
  "oak_stairs[facing=east]",
  "oak_stairs[facing=north]",
  "farmland",
  "soul_sand",
  "chest",
  "hopper",
  "enchanting_table",
  "oak_trapdoor[facing=east,half=bottom,open=false]",
  "oak_trapdoor[facing=north,half=top,open=false]",
])("walks over %s as before", async (block) => {
  const t = await flee(
    passage((y) => (y === 63 ? block : undefined)),
    [0.5, 64, 0.5],
    [-2, 64, 0],
  );
  expect(t.lava.burned).toBe(0);
  expect(t.x).toBeGreaterThan(1.5);
  expect(t.escapes.at(-1)?.result).toBe("safe");
});

it.each(["white_carpet", "repeater", "snow"])("and over %s on the floor", async (block) => {
  const t = await flee(
    passage((y) => (y === 64 ? block : undefined)),
    [0.5, 64, 0.5],
    [-2, 64, 0],
  );
  expect(t.lava.burned).toBe(0);
  expect(t.x).toBeGreaterThan(1.5);
});

const deadEnd =
  (block: string, bottom: number): Terrain =>
  (x, y, z) => {
    if (z !== 0 || x < -4 || x > 1) return y < 72 ? "stone" : "air";
    if (x === 1 && y < 64) return shaft(block, y, bottom);
    return y < 64 ? "stone" : "air";
  };

it.each([
  [TRAPDOORS[0]!, 62],
  [TRAPDOORS[1]!, 58],
  [TRAPDOORS[2]!, 54],
  [TRAPDOORS[3]!, 54],
  [LADDERS[1]!, 54],
  [LADDERS[2]!, 54],
])("when nothing else is left it takes the shaft with %s, down to %i", async (block, bottom) => {
  const t = await flee(deadEnd(block, bottom), [0.5, 64, 0.5], [-2, 64, 0], true);
  expect(t.y).toBeCloseTo(bottom, 1);
  expect(t.lava.burned).toBe(0);
});

it("but not one so deep that the fall kills", async () => {
  const t = await flee(deadEnd(TRAPDOORS[0]!, 34), [0.5, 64, 0.5], [-2, 64, 0], true);
  expect(t.stats.lowest).toBeGreaterThan(63);
});

/** A passage one block wide with these shafts in its floor, by x, and one more beside its start. */
const shafts =
  (inFloor: Record<number, string>, beside?: string): Terrain =>
  (x, y, z) => {
    if (beside && x === 0 && z === 1)
      return y < 64 ? shaft(beside, y, 56) : y < 66 ? "air" : "stone";
    if (z !== 0 || x < -4 || x > 12) return y < 72 ? "stone" : "air";
    const block = inFloor[x];
    if (block && y < 64) return shaft(block, y, 20);
    return y < 64 ? "stone" : "air";
  };
const [NORTH, SOUTH, EAST, WEST] = TRAPDOORS as [string, string, string, string];
const DELAYS = [0, 50, 100, 150, 200, 250];

it.each([EAST, WEST])(
  "crosses a deadly shaft whose plate lies across its way: %s",
  async (block) => {
    for (const from of [-2, -3])
      for (const delay of DELAYS) {
        const t = await flee(shafts({ 1: block }), [0.5, 64, 0.5], [from, 64, 0], true, delay);
        expect.soft(t.x, `lava at ${from}, ${delay} ms later`).toBeGreaterThan(2);
        expect.soft(t.stats.lowest).toBeGreaterThan(63);
        expect.soft(t.lava.burned).toBe(0);
      }
  },
);

it.each<[string, Record<number, string>]>([
  ["whose plate lies along its way", { 1: NORTH }],
  ["whose plate lies along its way, on the other side", { 1: SOUTH }],
  ["right behind another", { 1: EAST, 2: EAST }],
])("rather than cross a deadly shaft %s it takes a fall that it survives", async (_name, floor) => {
  for (const from of [-2, -3])
    for (const delay of DELAYS) {
      const t = await flee(shafts(floor, NORTH), [0.5, 64, 0.5], [from, 64, 0], true, delay);
      expect.soft(t.y, `lava at ${from}, ${delay} ms later`).toBeCloseTo(56, 1);
      expect.soft(t.lava.burned).toBe(0);
    }
});

it.each([0.94, 0.97, 1])(
  "goes round the corner to a step up without a jump against the wall, from z=%d",
  async (z) => {
    // As on the real server: a fence post behind it, lava in front, and the only way out up beside the lava.
    const terrain: Terrain = (bx, y, bz) => {
      if (bx === 0 && y === 64 && bz === 0) return "oak_fence";
      if (bx === 0 && bz > -4 && bz < 7) return y < 64 ? "stone" : "air";
      if (bx === 1 && bz === 1) return y < 65 ? "stone" : "air";
      return y < 72 ? "stone" : "air";
    };
    for (let delay = 0; delay < 500; delay += 25) {
      const t = await flee(terrain, [0.5, 64, z], [0, 64, 3], true, delay);
      expect.soft(t.lava.burned, `${delay} ms later`).toBe(0);
      expect.soft(t.x).toBeGreaterThan(1.2);
      expect.soft(t.y).toBeCloseTo(65, 1);
    }
  },
);
