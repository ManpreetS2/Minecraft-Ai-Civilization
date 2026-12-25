/** Doors, gates, ladders and vines on a trip, with the installed physics and 1.21.11 blocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moveToPosition } from "./pathing.js";
import { field, landWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];

async function trip(terrain: Terrain, from: Spot, to: Spot, doorsStuck = false) {
  const world = landWorld(terrain, from);
  world.doorsStuck = doorsStuck;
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
  const { x, y, z } = world.bot.entity.position;
  world.close();
  return { result, climbed, at: { x, y, z }, ...world.stats };
}

/** A closed room of stone, x 4 to 10 and z -3 to 3, with a door of two halves in its west wall. */
const house = (door: string): Terrain =>
  field((x, y, z) => {
    if (x === 4 && z === 0 && y === 64) return `${door.slice(0, -1)},half=lower]`;
    if (x === 4 && z === 0 && y === 65) return `${door.slice(0, -1)},half=upper]`;
    const inside = x > 4 && x < 10 && Math.abs(z) < 3 && y < 67;
    return x >= 4 && x <= 10 && Math.abs(z) <= 3 && y >= 64 && y <= 67 && !inside
      ? "stone"
      : undefined;
  });
const OUTSIDE: Spot = [0.5, 64, 0.5];
const INSIDE: Spot = [7.5, 64, 1.5];

describe.concurrent("doors", () => {
  const closed = ["east", "west"].flatMap((facing) =>
    ["left", "right"].map((hinge) => `oak_door[facing=${facing},hinge=${hinge},open=false]`),
  );
  it.each([...closed, "copper_door[facing=east,open=false]"])(
    "goes in through %s",
    async (door) => {
      const { result, clicked, at } = await trip(house(door), OUTSIDE, [8, 64, 1]);
      expect(result).toMatchObject({ success: true });
      expect(at.x).toBeGreaterThan(5);
      expect(clicked).toHaveLength(1);
    },
    20_000,
  );

  it("comes out again", async () => {
    const door = "oak_door[facing=east,open=false]";
    const { result, clicked } = await trip(house(door), INSIDE, [0, 64, 0]);
    expect(result).toMatchObject({ success: true });
    expect(clicked).toEqual(["oak_door"]);
  }, 20_000);

  it.each(["oak_door", "iron_door"])(
    "walks through an open %s and leaves it alone",
    async (name) => {
      const { result, clicked } = await trip(
        house(`${name}[facing=east,open=true]`),
        OUTSIDE,
        [8, 64, 1],
      );
      expect(result).toMatchObject({ success: true });
      expect(clicked).toEqual([]);
    },
    20_000,
  );

  it("goes through a gate with one click, and a door that does not answer gets one too", async () => {
    const fence = field((x, y, z) => {
      if (x !== 4 || y !== 64) return undefined;
      return z === 0 ? "oak_fence_gate[facing=east]" : "oak_fence[north=true,south=true]";
    });
    const gate = await trip(fence, OUTSIDE, [8, 64, 0]);
    expect(gate.result).toMatchObject({ success: true });
    expect(gate.clicked).toHaveLength(1);
    const door = await trip(house("oak_door[facing=east,open=false]"), OUTSIDE, [8, 64, 1], true);
    expect(door.result.success).toBe(false);
    expect(door.clicked.length).toBeLessThanOrEqual(2);
  }, 40_000);

  it.each(["iron_door[facing=east,open=false]", "oak_door[facing=north,open=true]"])(
    "does not get in through %s, and does not click it",
    async (door) => {
      const { result, clicked, at } = await trip(house(door), OUTSIDE, [8, 64, 1]);
      expect(result.success).toBe(false);
      expect(clicked).toEqual([]);
      expect(at.x > 4 && at.x < 10 && Math.abs(at.z - 0.5) < 3).toBe(false);
    },
    20_000,
  );
});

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
