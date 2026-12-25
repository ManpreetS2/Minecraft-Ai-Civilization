import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";
import { DARK_RANGE, directionTo, lookAround, SIGHT_RANGE, skyDimming } from "./surroundings.js";

/** The world and chunk code a live body runs on, filled by hand. */
const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const registry = require("prismarine-registry")("1.21.11");
const Chunk = require("prismarine-chunk")(registry);
const Block = require("prismarine-block")(registry);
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
      // Daylight from the surface up to y 79, nothing sent above, as a server does, and no light below.
      chunk._loadSkyLightNibbles(4, Buffer.alloc(2048, 0xff));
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
  /** Replaces the light in every loaded chunk between y 64 and 79, as if deep underground or lit by lamps. */
  const light = (kind: "Sky" | "Block", level: number) => {
    for (let cx = -2; cx <= 2; cx += 1)
      for (let cz = -2; cz <= 2; cz += 1)
        sync.getColumn(cx, cz)[`_load${kind}LightNibbles`](4, Buffer.alloc(2048, level * 17));
  };
  const standIn = (name: string, props: Record<string, unknown>, y = 65) => {
    const { minStateId, maxStateId } = registry.blocksByName[name];
    for (let state = minStateId; state <= maxStateId; state += 1) {
      const has = Block.fromStateId(state, 0).getProperties();
      if (Object.entries(props).every(([key, value]) => has[key] === value)) {
        sync.setBlockStateId(new Vec3(0, y, 0), state);
        return;
      }
    }
    throw new Error(`no such state of ${name}`);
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
  return {
    bot,
    sync,
    light,
    standIn,
    set,
    spawn,
    join,
    wall,
    tree,
    look: () => lookAround(bot as unknown as Bot)!,
  };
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

describe("standing inside part of a block", () => {
  it("does not see through the closed door it stands in, but sees the other way", () => {
    const w = world();
    // Facing north, the closed panel fills the southern edge of the cell.
    w.standIn("oak_door", { half: "upper", facing: "north", open: false });
    w.tree(0, 10);
    w.join("Maya", [0.5, 64, 6.5]);
    w.join("Orion", [0.5, 65, -6.5]);
    expect(names(w.look().citizens)).toEqual(["Orion"]);
    expect(names(w.look().blocks)).toEqual(["oak_door"]);
  });

  it("does not see up through the closed trapdoor over its head", () => {
    const w = world();
    w.standIn("oak_trapdoor", { half: "top", open: false });
    for (let x = -3; x <= 3; x += 1) for (let z = -3; z <= 3; z += 1) w.set("coal_ore", x, 72, z);
    w.tree(0, -10);
    expect(names(w.look().blocks)).toEqual(["oak_trapdoor", "oak_log", "oak_leaves"]);
  });

  it("still sees out from under a top slab", () => {
    const w = world();
    // Raised half a block, with the slab's lower half free around the eyes.
    w.standIn("oak_slab", { type: "top" }, 66);
    w.bot.entity.position.y = 64.5;
    w.tree(0, -10);
    expect(names(w.look().blocks)).toContain("oak_log");
  });
});

describe("in the dark", () => {
  const scene = (time = 1_000) => {
    const w = world({ time: { timeOfDay: time } });
    w.tree(0, -10);
    w.join("Maya", [6.5, 64, 0.5]);
    w.spawn({ name: "zombie", at: [-6.5, 64, 0.5] });
    return w;
  };

  it("makes out neither blocks nor creatures, except very close by, and says so", () => {
    const w = scene();
    w.light("Sky", 0);
    w.set("chest", 2, 64, 0);
    w.spawn({ name: "creeper", at: [0.5, 64, 2.5] });
    const seen = w.look();
    expect(names(seen.blocks)).toEqual(["chest"]);
    expect([names(seen.hostiles), names(seen.citizens)]).toEqual([["creeper"], []]);
    expect(seen.unlit).toBe("dark");
    expect(world().look().unlit).toBeUndefined();
    expect(DARK_RANGE).toBe(3);
  });

  it("sees open ground by moonlight, but not what is shaded at night", () => {
    const w = scene(18_000);
    expect([names(w.look().hostiles), names(w.look().citizens)]).toEqual([["zombie"], ["Maya"]]);
    w.light("Sky", 14);
    expect(w.look()).toMatchObject({ hostiles: [], citizens: [], unlit: "dark" });
    w.bot.time.timeOfDay = 6_000;
    expect(names(w.look().hostiles)).toEqual(["zombie"]);
  });

  it("sees what lamps light, whether the server sent that light or a torch was only just placed", () => {
    const w = scene();
    w.light("Sky", 0);
    w.light("Block", 4);
    expect(names(w.look().citizens)).toEqual(["Maya"]);
    w.light("Block", 3);
    expect(names(w.look().citizens)).toEqual([]);
    w.set("torch", 10, 64, 0);
    const seen = w.look();
    expect(names(seen.citizens)).toEqual(["Maya"]);
    expect(names(seen.hostiles)).toEqual([]);
    // The torch itself is seen from the dark.
    expect(names(seen.blocks)).toEqual(["torch"]);
  });

  it("does not guess where the server sent no light", () => {
    const w = scene();
    for (let cx = -2; cx <= 2; cx += 1)
      for (let cz = -2; cz <= 2; cz += 1) w.sync.getColumn(cx, cz).skyLightSections.fill(null);
    expect(w.look()).toMatchObject({ blocks: [], hostiles: [], citizens: [], unlit: "unknown" });
  });

  it("dims the sky as the game does", () => {
    expect(skyDimming(6_000, false, false)).toBe(0);
    expect(skyDimming(18_000, false, false)).toBe(11);
    expect(skyDimming(18_000, true, true)).toBe(11);
    expect(skyDimming(6_000, true, false)).toBe(3);
    expect(skyDimming(undefined, false, false)).toBe(11);
  });
});

it("does not name a hidden coating, and lists a campfire as light only while it burns", () => {
  const w = world();
  w.set("waxed_copper_door", 3, 64, 0);
  w.set("campfire", -3, 64, 0, 0);
  w.set("campfire", -5, 64, 0, 4);
  const seen = w.look().blocks;
  expect(names(seen).sort()).toEqual(["campfire", "copper_door", "unlit campfire"]);
  expect(seen.find(({ name }) => name === "campfire")!.group).toBe("light sources");
  expect(seen.find(({ name }) => name === "unlit campfire")!.group).toBe("building blocks");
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

describe("the limits on one look", () => {
  it("finds a chest 25 blocks away on flat open ground, whichever way it lies", () => {
    for (let turn = 0; turn < 16; turn += 1) {
      const w = world();
      const angle = (turn / 16) * 2 * Math.PI;
      w.set("chest", Math.round(25 * Math.cos(angle)), 64, Math.round(25 * Math.sin(angle)));
      const seen = w.look();
      expect(names(seen.blocks)).toEqual(["chest"]);
      expect(seen.incomplete).toEqual([]);
    }
  });

  it("says so when the view is too wide open to finish", () => {
    const w = world();
    w.bot.entity.position.y = 110;
    expect(w.look().incomplete).toEqual(["blocks"]);
  });

  it("checks hostile mobs before a crowd of animals, and says that the crowd was cut", () => {
    const w = world();
    for (let i = 0; i < 250; i += 1)
      w.spawn({ name: "chicken", at: [(i % 25) / 3 - 4, 64, Math.floor(i / 25) / 3 - 4] });
    w.spawn({ name: "creeper", at: [13.5, 64, 0.5] });
    const seen = w.look();
    expect(names(seen.hostiles)).toEqual(["creeper"]);
    expect(seen.incomplete).toEqual(["animals"]);
  });

  it("says so when lamp light was not followed all the way", () => {
    const w = world();
    w.light("Sky", 0);
    for (let x = -28; x <= 28; x += 7) for (let z = -28; z <= 28; z += 7) w.set("torch", x, 64, z);
    w.set("stone", 20, 64, 3);
    expect(w.look().incomplete).toEqual([
      "hostiles",
      "animals",
      "otherCreatures",
      "citizens",
      "blocks",
    ]);
  });

  it("knows a big cave has no sky in sight without a full search", () => {
    const w = world();
    w.light("Sky", 0);
    for (let x = -32; x < 48; x += 1) for (let z = -32; z < 48; z += 1) w.set("stone", x, 79, z);
    expect(w.look()).toMatchObject({ incomplete: [] });
    expect(w.look().weather).toBeUndefined();
  });

  it("says so when the search for open sky ran out", () => {
    const w = world();
    // A roof far overhead makes every column a long, vain climb.
    for (let x = -32; x < 48; x += 1) for (let z = -32; z < 48; z += 1) w.set("stone", x, 250, z);
    const seen = w.look();
    expect(seen.weather).toBeUndefined();
    expect(seen.incomplete).toContain("weather");
  });
});

it("does a bounded amount of work, however open or crowded the place is", () => {
  const w = world();
  let reads = 0;
  for (let cx = -2; cx <= 2; cx += 1)
    for (let cz = -2; cz <= 2; cz += 1) {
      const column = w.sync.getColumn(cx, cz);
      for (const method of ["getBlockStateId", "getSkyLight", "getBlockLight"] as const) {
        const original = column[method].bind(column);
        column[method] = (at: Vec3) => {
          reads += 1;
          return original(at);
        };
      }
    }
  for (let i = 0; i < 1_500; i += 1)
    w.spawn({ name: "cow", at: [(i % 50) - 25 + 0.5, 64, Math.floor(i / 50) - 15 + 0.5] });
  expect(w.look().animals).toHaveLength(200);
  expect(reads).toBeLessThan(100_000);

  // Afloat in open water, where nothing stops any line of sight.
  const deep = new Chunk({ minY: -64, worldHeight: 384 });
  for (let y = 16; y < 112; y += 1)
    for (let x = 0; x < 16; x += 1)
      for (let z = 0; z < 16; z += 1)
        deep.setBlockStateId(new Vec3(x, y, z), registry.blocksByName.water.defaultState);
  const read = deep.getBlockStateId.bind(deep);
  deep.getBlockStateId = (at: Vec3) => {
    reads += 1;
    return read(at);
  };
  w.sync.getColumn = () => deep;
  reads = 0;
  expect(names(w.look().blocks)).toEqual(["water"]);
  expect(reads).toBeLessThan(150_000);
});

it("asks for the light of a cell only once in a look, however many lines of sight end there", () => {
  const w = world();
  const asked: string[] = [];
  for (let cx = -2; cx <= 2; cx += 1)
    for (let cz = -2; cz <= 2; cz += 1) {
      const column = w.sync.getColumn(cx, cz);
      const original = column.getBlockLight.bind(column);
      column.getBlockLight = (at: Vec3) => {
        asked.push(`${cx},${cz}: ${at.x},${at.y},${at.z}`);
        return original(at);
      };
    }
  w.look();
  expect(asked.length).toBeGreaterThan(0);
  expect(new Set(asked).size).toBe(asked.length);
});
