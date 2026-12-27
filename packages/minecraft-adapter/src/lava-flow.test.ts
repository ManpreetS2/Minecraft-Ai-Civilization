/** Where lava is expected, and when. */
import type { Bot } from "mineflayer";
import { afterEach, expect, it, vi } from "vitest";
import type * as Flow from "./lava-flow.js";
import { installLavaReflex } from "./lava-reflex.js";
import { installModernMovement } from "./movement-sync.js";
import { corridor, field, landWorld, type Terrain } from "./testing/land-world.js";
import { LETS_LAVA_IN } from "./testing/lava-server.js";

const seen = vi.hoisted(() => ({ arrivals: new Map<string, number>() }));
vi.mock("./lava-flow.js", async (original) => {
  const flow = await original<typeof Flow>();
  const lavaArrivals: typeof flow.lavaArrivals = (...args) =>
    (seen.arrivals = flow.lavaArrivals(...args));
  return { ...flow, lavaArrivals };
});
const { lavaArrivals } = await import("./lava-flow.js");
afterEach(() => vi.restoreAllMocks());

function arrivals(terrain: Terrain, changes: Parameters<typeof lavaArrivals>[1]) {
  const world = landWorld(terrain, [-3.5, 64, 0.5]);
  const found = lavaArrivals(world.bot as Bot, changes);
  world.close();
  return found;
}
const cell = (x: number) => ({ x, y: 64, z: 0 });
const beyond = (block: string) =>
  corridor((x, y) => (y !== 64 ? undefined : x === 0 ? "lava" : x === 1 ? block : undefined));

it("lava gets into every block that is not solid to the game", () => {
  const kept = [...LETS_LAVA_IN].filter(
    (block) => arrivals(beyond(block), [{ cell: cell(0), ago: 0 }]).get("1,64,0") !== 30,
  );
  expect(kept).toEqual([]);
});

it.each(["stone", "oak_slab", "cake", "oak_trapdoor", "piston_head", "oak_fence", "candle"])(
  "and not into %s",
  (block) => {
    const found = arrivals(beyond(block), [{ cell: cell(0), ago: 0 }]);
    expect([found.get("1,64,0"), found.get("-1,64,0")]).toEqual([undefined, 30]);
  },
);

it("lava beside water turns to stone, and nothing comes past it", () => {
  const terrain = corridor((x, y) =>
    y !== 64 ? undefined : x === 0 ? "lava" : x === 2 ? "water" : undefined,
  );
  const found = arrivals(terrain, [{ cell: cell(0), ago: 0 }]);
  expect([...found.keys()].sort()).toEqual(["-1,64,0", "-2,64,0", "-3,64,0"]);
});

const poured = corridor((x, y) =>
  y !== 64 ? undefined : x === 0 ? "lava" : x === 1 ? "lava[level=2]" : undefined,
);
it("lava that has just come goes on a full delay later, whatever changed before it", () => {
  const found = arrivals(poured, [
    { cell: cell(0), ago: 35, lavaFor: 35 },
    { cell: cell(1), ago: 5, lavaFor: 5 },
  ]);
  expect(found.get("2,64,0")).toBe(25);
});

it("lava that was there already goes on after the first change, in whatever order they are told", () => {
  for (const agos of [
    [20, 5],
    [5, 20],
  ])
    expect(
      arrivals(
        poured,
        agos.map((ago) => ({ cell: cell(1), ago })),
      ).get("2,64,0"),
    ).toBe(10);
});

it("lava that falls on lava fills it up, and that runs on further", () => {
  const shaft: Terrain = (x, y, z) => {
    if (z !== 0 || y < 64 || (y > 64 && x !== 0)) return "stone";
    return x !== 0 || y === 65 || y > 66 ? "air" : y === 66 ? "lava" : "lava[level=6]";
  };
  const found = arrivals(shaft, [{ cell: { x: 0, y: 66, z: 0 }, ago: 0 }]);
  expect([1, 2, 3].map((x) => found.get(`${x},64,0`))).toEqual([90, 120, 150]);
});

it("a cell gets its lava from the fullest cell beside it", () => {
  const passages: Terrain = (x, y, z) => {
    if (y !== 64 || (z !== 0 && x !== 1) || z < 0 || z > 2) return "stone";
    if (z === 0 && x === 0) return "lava[level=2]";
    return z === 0 && x === 2 ? "lava[level=4]" : "air";
  };
  const found = arrivals(passages, [{ cell: cell(3), ago: 0 }]);
  expect([found.get("1,64,0"), found.get("1,64,1")]).toEqual([30, 60]);
});

it("the reflex knows which lava came lately, and forgets no earlier change", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const world = landWorld(
    field(() => undefined),
    [-8.5, 64, 0.5],
  );
  installModernMovement(world.bot);
  installLavaReflex(world.bot);
  const ticks = (n: number) =>
    new Promise<void>((resolve) => {
      let left = n;
      const count = () => {
        left -= 1;
        if (left > 0) return;
        world.bot.removeListener("physicsTick", count);
        resolve();
      };
      world.bot.on("physicsTick", count);
    });
  world.set(0, 64, 0, "lava");
  await ticks(35);
  world.set(1, 64, 0, "lava[level=2]");
  await ticks(8);
  const fresh = seen.arrivals.get("2,64,0");
  await ticks(12);
  world.set(1, 64, 0, "lava[level=2]");
  await ticks(6);
  const again = seen.arrivals.get("2,64,0");
  world.close();
  expect(fresh).toBeGreaterThan(20);
  expect(fresh).toBeLessThanOrEqual(30);
  expect(again).toBeLessThanOrEqual(10);
}, 20_000);
