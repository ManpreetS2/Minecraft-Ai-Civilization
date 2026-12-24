import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";
import { directionTo, lookAround, SIGHT_RANGE } from "./surroundings.js";

/** The world and chunk code a live body runs on, filled by hand. */
const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const registry = require("prismarine-registry")("1.21.11");
const Chunk = require("prismarine-chunk")(registry);
const World = require("prismarine-world")(registry);

const GROUND = 63;

type Entity = { name: string; type?: string; at: [number, number, number] } & Record<
  string,
  unknown
>;

/** Flat stone below y 64 with a grass top, two chunks out from the origin; the citizen stands at the origin. */
function world(over: Record<string, unknown> = {}) {
  const sync = new World(null, null).sync;
  const id = (name: string, variant = 0) => registry.blocksByName[name].minStateId + variant;
  for (let cx = -2; cx <= 2; cx += 1)
    for (let cz = -2; cz <= 2; cz += 1) {
      const chunk = new Chunk({ minY: -64, worldHeight: 384 });
      for (let x = 0; x < 16; x += 1)
        for (let z = 0; z < 16; z += 1)
          for (let y = 40; y <= GROUND; y += 1)
            chunk.setBlockStateId(
              new Vec3(x, y, z),
              id(y === GROUND ? "grass_block" : "stone", y === GROUND ? 1 : 0),
            );
      const plains = registry.biomesByName.plains.id;
      for (let y = 32; y < 128; y += 4)
        for (let x = 0; x < 16; x += 4)
          for (let z = 0; z < 16; z += 4) chunk.setBiome(new Vec3(x, y, z), plains);
      sync.setColumn(cx, cz, chunk, false);
    }
  const set = (name: string, x: number, y: number, z: number, variant = 0) =>
    sync.setBlockStateId(new Vec3(x, y, z), id(name, variant));
  const self = { id: 0, position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 };
  const entities: Record<number, unknown> = { 0: self };
  const players: Record<string, unknown> = { Atlas: { entity: self } };
  const bot = {
    username: "Atlas",
    entity: self,
    entities,
    players,
    registry,
    world: sync,
    blockAt: (at: Vec3) => sync.getBlock(at),
    game: { dimension: "overworld" },
    time: { timeOfDay: 1_000 },
    isRaining: false,
    thunderState: 0,
    ...over,
  };
  let next = 1;
  const spawn = ({ at, ...rest }: Entity) => {
    const known = registry.entitiesByName[rest.name];
    const entity: Record<string, unknown> = {
      id: next,
      type: known?.type,
      height: known?.height,
      position: new Vec3(...at),
      ...rest,
    };
    entities[next] = entity;
    next += 1;
    return entity;
  };
  const join = (username: string, at: [number, number, number], more: object = {}) => {
    players[username] = { entity: spawn({ name: "player", at, username }), ...more };
  };
  /** A wall across the whole northern side, high enough that nothing shows over it. */
  const wall = (name = "stone", z = -4) => {
    for (let x = -40; x <= 39; x += 1) for (let y = 64; y < 110; y += 1) set(name, x, y, z);
  };
  const tree = (x: number, z: number) => {
    for (let y = 64; y < 69; y += 1) set("oak_log", x, y, z, 1);
    set("oak_leaves", x, 69, z);
  };
  return { sync, set, spawn, join, wall, tree, look: () => lookAround(bot as unknown as Bot)! };
}

const names = (seen: Array<{ name: string }>) => seen.map(({ name }) => name);

describe("what a citizen sees of the blocks around it", () => {
  it("reports a visible tree with its distance and direction", () => {
    const w = world();
    w.tree(0, -10);
    const log = w.look().blocks.find(({ name }) => name === "oak_log")!;
    expect(log).toMatchObject({ group: "trees", direction: "north" });
    expect(log.distance).toBeCloseTo(10, 0);
  });

  it("does not report a tree behind a wall", () => {
    const w = world();
    w.tree(0, -10);
    w.wall();
    expect(names(w.look().blocks)).toEqual(["stone"]);
  });

  it("does not see between two blocks that touch only at an edge", () => {
    const w = world();
    // A closed ring of diagonal steps: every gap in it is an edge.
    for (let y = 64; y < 110; y += 1)
      for (let i = 0; i < 6; i += 1)
        for (const [x, z] of [
          [i, -6 + i],
          [6 - i, i],
          [-i, 6 - i],
          [-6 + i, -i],
        ] as const)
          w.set("cobblestone", x, y, z);
    w.tree(12, -12);
    w.tree(7, -7);
    w.join("Maya", [5.5, 64, -4.5]);
    const seen = w.look();
    expect(names(seen.blocks)).not.toContain("oak_log");
    expect(seen.citizens).toEqual([]);
  });

  it("reports nothing buried, and an ore only once a face is open to it", () => {
    const w = world();
    w.set("coal_ore", 1, 60, 0);
    w.set("diamond_ore", 1, 62, 0);
    w.set("chest", -3, 61, 0);
    expect(w.look().blocks).toEqual([]);
    w.set("air", 1, 63, 0);
    expect(names(w.look().blocks)).toEqual(["diamond_ore"]);
  });

  it("does not tell an infested block from a plain one", () => {
    const w = world();
    w.set("infested_stone", 3, 64, 0);
    expect(names(w.look().blocks)).toEqual(["stone"]);
  });

  it("sees through glass, fences and water, but not leaves, a door or tinted glass", () => {
    for (const [name, through] of [
      ["glass", true],
      ["oak_fence", true],
      ["water", true],
      ["oak_leaves", false],
      ["oak_door", false],
      ["tinted_glass", false],
      ["lava", false],
    ] as const) {
      const w = world();
      w.tree(0, -10);
      w.wall(name);
      expect([name, names(w.look().blocks).includes("oak_log")]).toEqual([name, through]);
    }
  });

  it("takes an unloaded chunk as not seen, and never looks through one", () => {
    const w = world();
    // The chunk to the north is missing; the one behind it is loaded.
    w.tree(8, -20);
    w.join("Maya", [8.5, 64, -20.5]);
    w.spawn({ name: "zombie", at: [8.5, 64, -10.5] });
    expect(names(w.look().blocks)).toContain("oak_log");
    for (let cx = -2; cx <= 2; cx += 1) w.sync.unloadColumn(cx, -1);
    expect(w.look()).toMatchObject({ blocks: [], citizens: [], hostiles: [] });
  });

  it("sees nothing with its head inside a solid block", () => {
    const w = world();
    w.tree(0, -10);
    w.set("sand", 0, 65, 0);
    w.set("diamond_ore", 1, 65, 0);
    expect(w.look()).toMatchObject({ blocks: [], citizens: [] });
    expect(w.look().weather).toBeUndefined();
  });

  it("stops at the stated range", () => {
    const w = world();
    w.tree(0, -(SIGHT_RANGE + 2));
    expect(w.look().blocks).toEqual([]);
  });
});

describe("what a citizen sees of others", () => {
  it("names a citizen in line of sight, and not one behind a wall", () => {
    const w = world();
    w.join("Maya", [5.5, 64, 0.5]);
    w.join("Orion", [0.5, 64, -9.5]);
    expect(names(w.look().citizens)).toEqual(["Maya", "Orion"]);
    expect(w.look().citizens[0]).toMatchObject({ distance: 5, direction: "east" });
    w.wall();
    expect(names(w.look().citizens)).toEqual(["Maya"]);
  });

  it("leaves out anyone underground, out of range, unloaded, invisible or spectating", () => {
    const w = world();
    w.set("air", 3, 60, 0);
    w.set("air", 3, 61, 0);
    w.join("Below", [3.5, 60, 0.5]);
    w.join("Far", [0.5, 64, SIGHT_RANGE + 3]);
    w.join("Unseen", [2.5, 64, 0.5], { entity: undefined });
    w.join("Watching", [2.5, 64, 2.5], { gamemode: 3 });
    const hidden = w.spawn({ name: "zombie", at: [4.5, 64, 0.5], metadata: [0x20] });
    expect(w.look()).toMatchObject({ citizens: [], hostiles: [] });
    hidden.metadata = [0];
    expect(names(w.look().hostiles)).toEqual(["zombie"]);
  });

  it("sees someone over a low wall, and sorts creatures into hostile, animal and other", () => {
    const w = world();
    for (let x = -5; x <= 5; x += 1) w.set("stone", x, 64, -3);
    w.join("Maya", [0.5, 64, -5.5]);
    w.spawn({ name: "creeper", at: [0.5, 64, 8.5] });
    w.spawn({ name: "slime", at: [0.5, 64, 6.5] });
    w.spawn({ name: "cow", at: [6.5, 64, 6.5] });
    w.spawn({ name: "villager", at: [-6.5, 64, 6.5] });
    w.spawn({ name: "item", at: [1.5, 64, 1.5] });
    const seen = w.look();
    expect(names(seen.citizens)).toEqual(["Maya"]);
    expect(names(seen.hostiles)).toEqual(["slime", "creeper"]);
    expect(seen.animals).toEqual([
      expect.objectContaining({ name: "cow", direction: "south-east" }),
    ]);
    expect(names(seen.otherCreatures)).toEqual(["villager"]);
  });
});

describe("the sky", () => {
  it("gives the weather only where open sky can be seen", () => {
    expect(world().look().weather).toBe("clear");
    const w = world({ isRaining: true });
    expect(w.look().weather).toBe("rain");
    for (let x = -1; x <= 1; x += 1)
      for (let y = 64; y <= 66; y += 1)
        for (let z = -1; z <= 1; z += 1) if (x || z || y === 66) w.set("stone", x, y, z);
    expect(w.look().weather).toBeUndefined();
    expect(w.look().timeOfDay).toBe(1_000);
    w.set("glass", 1, 65, 0);
    expect(w.look().weather).toBe("rain");
  });

  it("says what falls in the biome the citizen looks at", () => {
    for (const [biome, weather] of [
      ["desert", "overcast"],
      ["snowy_plains", "snow"],
    ] as const) {
      const w = world({ isRaining: true });
      w.sync.getBiome = () => registry.biomesByName[biome].id;
      expect(w.look().weather).toBe(weather);
    }
  });

  it("gives neither time nor weather where there is no day", () => {
    const seen = world({ game: { dimension: "the_nether" }, isRaining: true }).look();
    expect([seen.timeOfDay, seen.weather]).toEqual([undefined, undefined]);
  });
});

it("names rough directions", () => {
  const here = { x: 0, y: 64, z: 0 };
  expect(directionTo(here, { x: -9, y: 64, z: 1 })).toBe("west");
  expect(directionTo(here, { x: 0, y: 70, z: 9 })).toBe("south, higher up");
  expect(directionTo(here, { x: 0, y: 60, z: 0 })).toBe("below you");
});

it("reads a bounded number of blocks, however open or crowded the place is", () => {
  const w = world();
  let reads = 0;
  const getColumn = w.sync.getColumn.bind(w.sync);
  const wrapped = new Map<unknown, unknown>();
  w.sync.getColumn = (cx: number, cz: number) => {
    const column = getColumn(cx, cz);
    if (!column) return column;
    if (!wrapped.has(column))
      wrapped.set(column, {
        getBlockStateId: (at: Vec3) => {
          reads += 1;
          return column.getBlockStateId(at);
        },
      });
    return wrapped.get(column);
  };
  for (let i = 0; i < 1_500; i += 1)
    w.spawn({ name: "cow", at: [(i % 50) - 25 + 0.5, 64, Math.floor(i / 50) - 15 + 0.5] });
  w.look();
  // One read per cell of the volume in sight, and the separate limit for finding the sky.
  expect(reads).toBeLessThan((SIGHT_RANGE * 2 + 3) ** 3 + 20_001);
});
