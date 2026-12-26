/** Doors and gates on a trip, with the installed physics and 1.21.11 blocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { HOME_REACH, setHomeRecords, type HomeRecords } from "./door-owners.js";
import { configureMovements, moveToPosition } from "./pathing.js";
import { field, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];
const at = (to: Spot) => ({ x: to[0], y: to[1], z: to[2] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Options = {
  start?: (world: LandWorld) => void;
  records?: () => HomeRecords;
  timeoutMs?: number;
  signal?: AbortSignal;
};

async function trip(terrain: Terrain, from: Spot, to: Spot, options: Options = {}) {
  const world = landWorld(terrain, from);
  if (options.records) setHomeRecords(world.bot.username, options.records);
  await sleep(150);
  options.start?.(world);
  let inHouse = false;
  world.bot.on("physicsTick", () => {
    const { x, z } = world.bot.entity.position;
    if (x > 5 && x < 10 && Math.abs(z - 0.5) < 2) inHouse = true;
  });
  const { timeoutMs = 15_000, signal } = options;
  const result = await moveToPosition(world.bot, at(to), { range: 1, timeoutMs, signal });
  const { x, y, z } = world.bot.entity.position;
  const open = openDoors(world);
  world.close();
  return { result, at: { x, y, z }, open, inHouse, ...world.stats };
}

const openDoors = (world: LandWorld): string[] => {
  const found: string[] = [];
  for (let x = 3; x <= 15; x += 1)
    for (let z = -8; z <= 8; z += 1)
      for (const y of [64, 65]) {
        const block = world.bot.blockAt(new Vec3(x, y, z));
        if (!block || !/_door$|_gate$/.test(block.name) || !block.getProperties().open) continue;
        if (block.getProperties().half !== "upper") found.push(`${x},${z}`);
      }
  return found;
};

const half = (door: string, y: number) =>
  `${door.slice(0, -1)},half=${y === 64 ? "lower" : "upper"}]`;
/** A closed room of stone, x 4 to 10 and z -3 to 3, with a door of two halves in its west wall, and maybe its east. */
const house = (
  door: string,
  back = false,
  inside?: (x: number, y: number, z: number) => string | undefined,
): Terrain =>
  field((x, y, z) => {
    if ((x === 4 || (back && x === 10)) && z === 0 && (y === 64 || y === 65)) return half(door, y);
    const within = x > 4 && x < 10 && Math.abs(z) < 3 && y < 67;
    if (within) return inside?.(x, y, z);
    return x >= 4 && x <= 10 && Math.abs(z) <= 3 && y >= 64 && y <= 67 ? "stone" : undefined;
  });
/** A wall as long as the world, with one door. */
const longWall = (door: string): Terrain =>
  field((x, y, z) => {
    if (Math.abs(x) > 14 || Math.abs(z) > 30) return "stone";
    if (x !== 4 || y < 64 || y > 67) return undefined;
    return z === 0 && y < 66 ? half(door, y) : "stone";
  });
const OUTSIDE: Spot = [0.5, 64, 0.5];
const INSIDE: Spot = [7.5, 64, 1.5];
const CLOSED = "oak_door[facing=east,open=false]";
const OPEN = "oak_door[facing=east,open=true]";
const bed = (x: number, y: number, z: number) =>
  x === 8 && y === 64 && z === -2 ? "red_bed" : undefined;
const bedIs = (mine: boolean) => (): HomeRecords => ({
  buildings: [],
  things: [{ cell: { x: 8, y: 64, z: -2 }, mine }],
});
const buildingIs = (mine: boolean) => (): HomeRecords => ({
  buildings: [{ min: { x: 4, y: 64, z: -3 }, max: { x: 10, y: 67, z: 3 }, mine }],
  things: [],
});

describe.concurrent("using a door", () => {
  const closed = ["east", "west"].flatMap((facing) =>
    ["left", "right"].map((hinge) => `oak_door[facing=${facing},hinge=${hinge},open=false]`),
  );
  it.each([...closed, "copper_door[facing=east,open=false]"])(
    "goes in through %s and shuts it",
    async (door) => {
      const { result, clicked, at, open } = await trip(house(door), OUTSIDE, [8, 64, 1]);
      expect(result).toMatchObject({ success: true });
      expect(at.x).toBeGreaterThan(5);
      expect(clicked).toHaveLength(2);
      expect(open).toEqual([]);
    },
    20_000,
  );

  it("comes out again and shuts it", async () => {
    const { result, clicked, open } = await trip(house(CLOSED), INSIDE, [0, 64, 0]);
    expect(result).toMatchObject({ success: true });
    expect(clicked).toHaveLength(2);
    expect(open).toEqual([]);
  }, 20_000);

  it.each(["oak_door", "iron_door"])(
    "walks through an open %s and leaves it as it was",
    async (name) => {
      const terrain = house(`${name}[facing=east,open=true]`);
      const { result, clicked, open } = await trip(terrain, OUTSIDE, [8, 64, 1]);
      expect(result).toMatchObject({ success: true });
      expect(clicked).toEqual([]);
      expect(open).toEqual(["4,0"]);
    },
    20_000,
  );

  it("goes through a gate and shuts it", async () => {
    const fence = field((x, y, z) => {
      if (Math.abs(z) > 12) return "stone";
      if (x !== 4 || y !== 64) return undefined;
      return z === 0 ? "oak_fence_gate[facing=east]" : "oak_fence[north=true,south=true]";
    });
    const { result, clicked, open } = await trip(fence, OUTSIDE, [8, 64, 0]);
    expect(result).toMatchObject({ success: true });
    expect(clicked).toHaveLength(2);
    expect(open).toEqual([]);
  }, 20_000);

  it("does not click again and again on a door that does not answer", async () => {
    const { result, clicked } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
      start: (world) => (world.doorsStuck = true),
    });
    expect(result.success).toBe(false);
    expect(clicked.length).toBeLessThanOrEqual(2);
  }, 30_000);

  it.each(["iron_door[facing=east,open=false]", "oak_door[facing=north,open=true]"])(
    "does not get in through %s, and does not click it",
    async (door) => {
      const { result, clicked, inHouse } = await trip(house(door), OUTSIDE, [8, 64, 1]);
      expect(result.success).toBe(false);
      expect(clicked).toEqual([]);
      expect(inHouse).toBe(false);
    },
    20_000,
  );

  it("goes through one half of a double door, and shuts that", async () => {
    const pair: Terrain = (x, y, z) => {
      const hinge = z === 0 ? "left" : "right";
      return x === 4 && (z === 0 || z === 1) && (y === 64 || y === 65)
        ? half(`oak_door[facing=east,hinge=${hinge},open=false]`, y)
        : house(CLOSED)(x, y, z);
    };
    const { result, clicked, open } = await trip(pair, OUTSIDE, [8, 64, 1]);
    expect(result).toMatchObject({ success: true });
    // On a busy machine a search can end early and lead it to another door. Each click that opens has one that shuts.
    expect([2, 4]).toContain(clicked.length);
    expect(open).toEqual([]);
  }, 20_000);

  it("does not shut a door that someone opened while it was on its way", async () => {
    for (const afterMs of [300, 600, 900]) {
      const { result, clicked, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
        start: (world) =>
          setTimeout(() => {
            for (const y of [64, 65]) world.set(4, y, 0, half(OPEN, y));
          }, afterMs),
      });
      expect(result).toMatchObject({ success: true });
      // Once it has clicked itself, the door is its own to shut.
      if (clicked.length > 0) expect(clicked).toHaveLength(2);
      expect(open).toEqual(clicked.length > 0 ? [] : ["4,0"]);
    }
  }, 40_000);
});

describe.concurrent("which doors a trip uses", () => {
  it.each([CLOSED, OPEN])(
    "walks round a house it could cut through, with %s",
    async (door) => {
      const { result, clicked, inHouse } = await trip(house(door, true), OUTSIDE, [14, 64, 0]);
      expect(result).toMatchObject({ success: true });
      expect(clicked).toEqual([]);
      expect(inHouse).toBe(false);
    },
    20_000,
  );

  it("uses a door when the way round is long", async () => {
    const { result, clicked, open } = await trip(longWall(CLOSED), OUTSIDE, [10, 64, 0]);
    expect(result).toMatchObject({ success: true });
    expect(clicked).toHaveLength(2);
    expect(open).toEqual([]);
  }, 20_000);

  it.each<[string, () => HomeRecords]>([
    ["with someone else's bed in it", bedIs(false)],
    ["recorded as someone else's", buildingIs(false)],
    [
      "when the records cannot be read",
      () => {
        throw new Error("closed");
      },
    ],
  ])(
    "stays out of a building %s, and says why",
    async (_name, records) => {
      for (const door of [CLOSED, OPEN]) {
        const { result, clicked, inHouse } = await trip(
          house(door, false, bed),
          OUTSIDE,
          [8, 64, 1],
          { records },
        );
        expect(result.success).toBe(false);
        expect(result.success ? "" : result.error).toContain("belongs to someone else");
        expect(clicked).toEqual([]);
        expect(inHouse).toBe(false);
      }
    },
    40_000,
  );

  it.each([bedIs(true), buildingIs(true)])(
    "goes into its own (%#)",
    async (records) => {
      const { result, open } = await trip(house(CLOSED, false, bed), OUTSIDE, [8, 64, 1], {
        records,
      });
      expect(result).toMatchObject({ success: true });
      expect(open).toEqual([]);
    },
    20_000,
  );

  /** A stranger's house, x 4 to 14, with doors in its west and east wall and a bed or nothing. */
  const strangers =
    (walls: number, roof: "whole" | "hole", height = 3): Terrain =>
    (x, y, z) => {
      if (y < 64) return "grass_block";
      const top = 64 + height;
      if (x < 4 || x > 14 || Math.abs(z) > walls || y > top) return "air";
      if (y === top) return roof === "hole" && x === 9 && z === 0 ? "air" : "stone";
      if (x === 4 && z === 0 && y < 66) return half(CLOSED, y);
      if (x === 14 && z === 0 && y < 66) return half(CLOSED, y);
      if (x === 4 || x === 14 || Math.abs(z) === walls) return "stone";
      return x === 12 && y === 64 && z === -2 ? "red_bed" : "air";
    };
  const farBed = (mine: boolean) => (): HomeRecords => ({
    buildings: [],
    things: [{ cell: { x: 12, y: 64, z: -2 }, mine }],
  });
  const front = (mine: boolean) => (): HomeRecords => ({
    buildings: [],
    doorways: [{ cell: { x: 3, y: 64, z: 0 }, mine }],
    things: [],
  });
  const homes: Array<[string, Terrain, (mine: boolean) => () => HomeRecords, Spot, string]> = [
    ["a hole in the roof", strangers(3, "hole"), farBed, OUTSIDE, "may belong"],
    ["a big room", strangers(9, "whole", 7), farBed, OUTSIDE, "someone else"],
    ["only its front door on record", strangers(3, "whole"), front, [18.5, 64, 0.5], "belongs"],
    [
      "only its front door on record and a hole in the roof",
      strangers(3, "hole"),
      front,
      [18.5, 64, 0.5],
      "may belong",
    ],
  ];
  it.each(homes)(
    "stays out of someone else's house with %s",
    async (_name, terrain, records, from, why) => {
      const { result, clicked } = await trip(terrain, from, [9, 64, 1], {
        records: records(false),
      });
      expect(clicked).toEqual([]);
      expect(result.success).toBe(false);
      expect(result.success ? "" : result.error).toContain(why);
    },
    20_000,
  );
  it.each(homes.slice(0, 3))(
    "goes into its own house with %s",
    async (_name, terrain, records, from) => {
      // The neighbour's bed, in the open, must not shut it out of its own house.
      const { things, ...rest } = records(true)();
      const both = {
        ...rest,
        things: [...things, { cell: { x: 9, y: 64, z: 15 }, mine: false }],
      };
      const { result, clicked, open } = await trip(terrain, from, [9, 64, 1], {
        records: () => both,
        // Led to the other door, it walks round the whole house, and time runs on for a slow machine.
        timeoutMs: 40_000,
      });
      expect(result).toMatchObject({ success: true });
      // On a busy machine a search can end early and lead it to another door. Each click that opens has one that shuts.
      expect([2, 4]).toContain(clicked.length);
      expect(open).toEqual([]);
    },
    60_000,
  );
  it("uses a door nobody recorded when no home is as near as homes are large", async () => {
    const records = (x: number) => (): HomeRecords => ({
      buildings: [],
      things: [{ cell: { x, y: 64, z: 0 }, mine: false }],
    });
    const terrain = house(CLOSED);
    const far = await trip(terrain, OUTSIDE, [8, 64, 1], { records: records(4 - HOME_REACH - 1) });
    expect(far.result).toMatchObject({ success: true });
    const near = await trip(terrain, OUTSIDE, [8, 64, 1], { records: records(4 - HOME_REACH) });
    expect(near.clicked).toEqual([]);
  }, 40_000);
  it("uses a shed near a house that is clearly another one", async () => {
    const shed: Terrain = (x, y, z) =>
      z > 6 ? house(CLOSED, false, bed)(x, y, z - 10) : house(CLOSED)(x, y, z);
    const { result, clicked } = await trip(shed, OUTSIDE, [8, 64, 1], {
      records: () => ({ buildings: [], things: [{ cell: { x: 8, y: 64, z: 8 }, mine: false }] }),
    });
    expect(result).toMatchObject({ success: true });
    expect(clicked).toHaveLength(2);
  }, 20_000);

  it("leaves someone else's house by an open door, but does not open one", async () => {
    const records = bedIs(false);
    const left = await trip(house(OPEN, false, bed), INSIDE, [0, 64, 0], { records });
    expect(left.result).toMatchObject({ success: true });
    const shut = await trip(house(CLOSED, false, bed), INSIDE, [0, 64, 0], { records });
    expect(shut.result.success).toBe(false);
    expect(shut.clicked).toEqual([]);
  }, 40_000);
});

describe.concurrent("a door or gate where the ground goes up or down", () => {
  const GATE = "oak_fence_gate[facing=east,open=false]";
  const DOOR = "oak_door[facing=east,half=lower,open=false]";
  /** Ground up to `west` before x=4 and up to `east` behind it, with a wall across at x=4 and `ways` through it. */
  const step =
    (west: number, east: number, sill: number, ...ways: string[]): Terrain =>
    (x, y, z) => {
      if (Math.abs(x) > 14 || Math.abs(z) > 14) return y < 75 ? "stone" : "air";
      const way = z === 0 ? ways[x - 4] : undefined;
      const ground = x === 4 ? sill : x < 4 ? west : east;
      if (y < ground) return "stone";
      if (way && y === ground) return way;
      if (way?.includes("door") && y === ground + 1) return way.replace("lower", "upper");
      return x === 4 && y < 72 && !(way && y < ground + 3) ? "stone" : "air";
    };
  const cases: Array<[string, Terrain, number, number]> = [
    ["up a step into a door", step(64, 65, 65, DOOR), 64, 65],
    ["down a step into a door", step(65, 64, 64, DOOR), 65, 64],
    ["up a step into a gate", step(64, 65, 65, GATE), 64, 65],
    ["down a step into a gate", step(65, 64, 64, GATE), 65, 64],
    ["down a step behind a gate", step(65, 64, 65, GATE), 65, 64],
    ["two gates, one behind the other", step(64, 64, 64, GATE, GATE), 64, 64],
    ["a gate right before a door", step(64, 64, 64, GATE, DOOR), 64, 64],
  ];
  it.each(cases)(
    "%s",
    async (_name, terrain, from, to) => {
      const { result, clicked, open, longestFall } = await trip(
        terrain,
        [0.5, from, 0.5],
        [9, to, 0],
      );
      expect(result).toMatchObject({ success: true });
      expect(clicked.length).toBeGreaterThan(0);
      expect(open).toEqual([]);
      expect(longestFall).toBeLessThan(1.3);
    },
    20_000,
  );

  it("does not give a second gate up as a fence when the server is slow to open it", async () => {
    const terrain = step(64, 64, 64, GATE, GATE);
    const { result, clicked, open } = await trip(terrain, OUTSIDE, [9, 64, 0], {
      start: ({ bot }) => {
        const { activateBlock } = bot;
        bot.activateBlock = async (block, ...rest) => {
          setTimeout(() => void activateBlock(block, ...rest), 1_100);
        };
      },
      timeoutMs: 30_000,
    });
    expect(result).toMatchObject({ success: true });
    expect(clicked).toHaveLength(4);
    expect(open).toEqual([]);
  }, 40_000);

  it.each<[string, Terrain, number, number]>([
    ["an open gate", step(64, 64, 64, GATE.replace("false", "true")), 64, 64],
    ["an open gate up a step", step(64, 65, 65, GATE.replace("false", "true")), 64, 65],
    ["a closed gate down a step", step(65, 64, 64, GATE), 65, 64],
    ["a door up a step", step(64, 65, 65, DOOR), 64, 65],
  ])(
    "does not use %s of someone else, or climb over it",
    async (_name, terrain, from, to) => {
      const { result, clicked, at } = await trip(terrain, [0.5, from, 0.5], [9, to, 0], {
        records: () => ({
          buildings: [{ min: { x: 4, y: 64, z: -14 }, max: { x: 14, y: 70, z: 14 }, mine: false }],
          things: [],
        }),
      });
      expect(result.success).toBe(false);
      expect(clicked).toEqual([]);
      expect(at.x).toBeLessThan(4);
    },
    30_000,
  );
});

describe.concurrent("shutting a door", () => {
  const night = (world: LandWorld, x: number, z: number) => {
    const zombie = { id: 900, type: "hostile", name: "zombie", position: new Vec3(x, 64, z) };
    world.bot.entities[900] = zombie as never;
    return zombie;
  };

  it("shuts it at once with a mob at the door", async () => {
    let shutAfter = 0;
    const { result, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
      start: (world) => {
        const zombie = night(world, 2.5, 2.5);
        let through = 0;
        let ticks = 0;
        world.bot.on("physicsTick", () => {
          ticks += 1;
          if (through === 0 && world.bot.entity.position.x >= 5.3) through = ticks;
        });
        world.bot.on("blockUpdate", (_old, block) => {
          if (block?.getProperties().half !== "lower") return;
          if (block.getProperties().open) {
            zombie.position = new Vec3(3, 64, 0.5);
          } else shutAfter = ticks - through;
        });
      },
    });
    expect(result).toMatchObject({ success: true });
    expect(open).toEqual([]);
    expect(shutAfter).toBeGreaterThanOrEqual(0);
    // One second from when the body is out of the doorway, counted in its own time. How long it takes to walk through
    // is left out: on a busy machine it plans its way for longer.
    expect(shutAfter).toBeLessThan(20);
  }, 20_000);

  it("waits for someone in the doorway, or says that the door is still open", async () => {
    const follows = (stays: boolean) => (world: LandWorld) => {
      const zombie = night(world, 0.5, 6.5);
      world.bot.on("physicsTick", () => {
        const { x } = world.bot.entity.position;
        if (x > 5) zombie.position = new Vec3(4.5, 64, 0.5);
        if (x > 5 && !stays) setTimeout(() => delete world.bot.entities[900], 600);
      });
    };
    const gone = await trip(house(CLOSED), OUTSIDE, [6, 64, 1], { start: follows(false) });
    expect(gone.result).toMatchObject({ success: true });
    expect(gone.open).toEqual([]);
    const stays = await trip(house(CLOSED), OUTSIDE, [6, 64, 1], { start: follows(true) });
    expect(stays.result).toMatchObject({
      success: true,
      data: { doorsLeftOpen: [expect.stringContaining("someone stands in it")] },
    });
    expect(stays.clicked).toHaveLength(1);
  }, 40_000);

  it.each<[string, number]>([
    ["before it is in", 0],
    ["once it is through", 5.5],
  ])(
    "shuts it when the trip is called off %s",
    async (_name, from) => {
      const stop = new AbortController();
      const { result, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
        signal: stop.signal,
        start: ({ bot }) =>
          bot.on("physicsTick", () => {
            const isOpened = bot.blockAt(new Vec3(4, 64, 0))?.getProperties().open;
            if (isOpened && bot.entity.position.x >= from) stop.abort();
          }),
      });
      expect(result).toMatchObject({ success: false, code: "CANCELLED" });
      expect(open).toEqual([]);
    },
    20_000,
  );

  it("says so when the trip is called off in the doorway, and shuts it once it has moved", async () => {
    const world = landWorld(house(CLOSED), OUTSIDE);
    await sleep(150);
    const stop = new AbortController();
    world.bot.on("physicsTick", () => {
      if (world.bot.entity.position.x >= 4.3) stop.abort();
    });
    const result = await moveToPosition(world.bot, at([8, 64, 1]), {
      range: 1,
      timeoutMs: 15_000,
      signal: stop.signal,
    });
    expect(result).toMatchObject({
      success: false,
      code: "CANCELLED",
      details: { doorsLeftOpen: [expect.stringContaining("the body stands in it")] },
    });
    world.teleport(6.5, 64, 0.5);
    await sleep(1_000);
    const open = openDoors(world);
    world.close();
    expect(open).toEqual([]);
  }, 20_000);

  it("says so when the body dies on the way and wakes up elsewhere", async () => {
    const { result, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
      start: (world) =>
        world.bot.on("blockUpdate", (_old, block) => {
          if (!block?.getProperties().open) return;
          world.bot.emit("death");
          world.teleport(-20.5, 64, 0.5);
        }),
    });
    expect(result).toMatchObject({
      success: false,
      code: "DEAD",
      details: { doorsLeftOpen: [expect.stringContaining("4 64 0")] },
    });
    expect(open).toEqual(["4,0"]);
  }, 20_000);

  it.each([2_100, 2_300, 2_600, 3_200])(
    "shuts a door that opens only %i ms after the click",
    async (delay) => {
      const world = landWorld(house(CLOSED), OUTSIDE);
      await sleep(150);
      const { bot } = world;
      const { activateBlock } = bot;
      let late = delay;
      bot.activateBlock = async (block, ...rest) => {
        const ms = late;
        late = 0;
        setTimeout(() => void activateBlock(block, ...rest), ms);
      };
      const result = await moveToPosition(bot, at([8, 64, 1]), { range: 1, timeoutMs: 6_000 });
      await sleep(1_500);
      // It may be on its way round the house by then. A door that it cannot reach any more is reported.
      const reported = JSON.stringify(result).includes("4 64 0 (out of reach)");
      const until = Date.now() + 3_000;
      while (!reported && openDoors(world).length > 0 && Date.now() < until) await sleep(50);
      const open = openDoors(world);
      world.close();
      if (!reported) expect(open).toEqual([]);
    },
    20_000,
  );

  it.each([1_000, 1_800, 2_600])(
    "waits for the answer to the click that shuts it, on a server that takes %i ms",
    async (delay) => {
      const { result, open } = await trip(house(CLOSED), OUTSIDE, [6, 64, 1], {
        start: ({ bot }) => {
          let clicks = 0;
          const { activateBlock } = bot;
          bot.activateBlock = async (block, ...rest) => {
            setTimeout(() => void activateBlock(block, ...rest), clicks++ === 0 ? 0 : delay);
          };
        },
      });
      expect(result).toMatchObject({ success: true });
      expect(open).toEqual([]);
    },
    20_000,
  );

  it.each([3.9, 4])(
    "shuts the door that it had to open again after it was knocked back at x %f",
    async (x) => {
      for (let round = 0; round < 3; round += 1) {
        const world = landWorld(house(CLOSED), OUTSIDE);
        await sleep(150);
        const { bot } = world;
        const knock = () => {
          if (bot.entity.position.x < x) return;
          bot.removeListener("physicsTick", knock);
          world.push(-0.7, 0.35, 0);
        };
        bot.on("physicsTick", knock);
        const result = await moveToPosition(bot, at([8, 64, 1]), { range: 1, timeoutMs: 15_000 });
        const open = openDoors(world);
        world.close();
        expect(result).toMatchObject({ success: true });
        expect(open).toEqual([]);
      }
    },
    60_000,
  );

  it.each([0, 1_000])(
    "does not wait for a door that it blocks itself when it is called off, on a server that takes %i ms more",
    async (delay) => {
      const cancel = new AbortController();
      // Ticks since then, not time: a busy machine is slow without the body waiting for anything.
      let ticks = -1;
      const { result, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
        signal: cancel.signal,
        start: ({ bot }) => {
          const { activateBlock } = bot;
          bot.activateBlock = async (block, ...rest) => {
            setTimeout(() => void activateBlock(block, ...rest), delay);
          };
          bot.on("physicsTick", () => {
            if (ticks >= 0) ticks += 1;
            if (ticks >= 0 || bot.entity.position.x < 4.3) return;
            ticks = 0;
            cancel.abort();
          });
        },
      });
      expect(ticks).toBeGreaterThanOrEqual(0);
      expect(ticks).toBeLessThan(18);
      expect(open).toEqual(["4,0"]);
      expect(JSON.stringify(result)).toContain("4 64 0 (the body stands in it)");
    },
    20_000,
  );

  it("says so when it is carried off before it could", async () => {
    const cancel = new AbortController();
    const { result, open } = await trip(house(CLOSED), OUTSIDE, [8, 64, 1], {
      signal: cancel.signal,
      start: (world) =>
        world.bot.on("blockUpdate", (_old, block) => {
          if (!block?.getProperties().open) return;
          world.teleport(-20.5, 64, 0.5);
          cancel.abort();
        }),
    });
    expect(open).toEqual(["4,0"]);
    expect(JSON.stringify(result)).toContain("4 64 0 (out of reach)");
  }, 20_000);
});

describe("two bodies at one door", () => {
  it.each([0, 300, 700, 1_200])(
    "both get in, and it ends shut (%i ms apart)",
    async (gap) => {
      const first = landWorld(house(CLOSED), OUTSIDE);
      const second = landWorld(house(CLOSED), [0.5, 64, 2.5], first);
      await sleep(150);
      const go = (world: LandWorld, to: Spot) =>
        moveToPosition(world.bot, at(to), { range: 1, timeoutMs: 15_000 });
      const results = await Promise.all([
        go(first, [8, 64, 2]),
        sleep(gap).then(() => go(second, [8, 64, -2])),
      ]);
      await sleep(300);
      const open = openDoors(first);
      first.close();
      second.close();
      expect(results).toMatchObject([{ success: true }, { success: true }]);
      expect(open).toEqual([]);
    },
    30_000,
  );

  it("one comes out while the other goes in", async () => {
    const first = landWorld(house(CLOSED), OUTSIDE);
    const second = landWorld(house(CLOSED), INSIDE, first);
    await sleep(150);
    const results = await Promise.all([
      moveToPosition(first.bot, at([8, 64, -2]), { range: 1, timeoutMs: 20_000 }),
      moveToPosition(second.bot, at([0, 64, 3]), { range: 1, timeoutMs: 20_000 }),
    ]);
    await sleep(300);
    const open = openDoors(first);
    first.close();
    second.close();
    expect(results).toMatchObject([{ success: true }, { success: true }]);
    expect(open).toEqual([]);
  }, 30_000);
});

describe("the search for a way", () => {
  /** The cells of the way from in front of a wall to behind it. A little is searched at a time, as in busy ticks. */
  const way = (terrain: Terrain, sliceMs: number) => {
    const { bot, close } = landWorld(terrain, [1.5, 64, 0.5]);
    type Route = { status: string; path: Array<{ x: number; y: number; z: number }> };
    const pathfinder = configureMovements(bot) as unknown as {
      movements: unknown;
      getPathFromTo(
        movements: unknown,
        from: unknown,
        goal: unknown,
        options: { timeout: number; tickTimeout: number },
      ): Iterable<{ result: Route }>;
    };
    const goal = {
      heuristic: (n: { x: number; z: number }) => Math.abs(9 - n.x) + Math.abs(n.z),
      isEnd: (n: { x: number; z: number }) => Math.floor(n.x) === 9 && Math.floor(n.z) === 0,
      hasChanged: () => false,
      isValid: () => true,
    };
    const options = { timeout: 20_000, tickTimeout: sliceMs };
    let slices = 0;
    let last: Route | undefined;
    for (const { result } of pathfinder.getPathFromTo(
      pathfinder.movements,
      bot.entity.position,
      goal,
      options,
    )) {
      slices += 1;
      last = result;
      // Every route so far is walked at once, for which its steps are moved to the middle of their cells.
      bot.emit("path_update" as never, result as never);
    }
    close();
    const cells = last!.path.map(({ x, z }) => `${Math.floor(x)},${Math.floor(z)}`);
    return { status: last!.status, cells, slices };
  };

  it.each([OPEN, CLOSED])("finds the way through %s also when it takes many ticks", (door) => {
    const atOnce = way(longWall(door), 10_000);
    expect(atOnce).toMatchObject({ status: "success", slices: 1 });
    expect(atOnce.cells).toContain("4,0");
    const slowly = way(longWall(door), 0.01);
    expect(slowly.slices).toBeGreaterThan(5);
    expect(slowly).toMatchObject({ status: "success", cells: atOnce.cells });
  });
});
