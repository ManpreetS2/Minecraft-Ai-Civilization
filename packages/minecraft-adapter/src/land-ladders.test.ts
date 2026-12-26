/** Ladders and vines on a trip, with the installed physics and 1.21.11 blocks. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moveToPosition } from "./pathing.js";
import { field, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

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
  const { y } = world.bot.entity.position;
  world.close();
  return { result, climbed, y, ...world.stats };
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

  /** A cliff 5 high with a way down at x 4, z 0. `more` changes what is around it. */
  const downTo = (climb: string, more: Terrain) =>
    trip((x, y, z) => more(x, y, z) ?? cliff(climb)(x, y, z), [7.5, 69, 0.5], [0, 64, 0]);
  const LADDER = "ladder[facing=west]";
  const VINE = "vine[east=true]";
  const at =
    (cells: Array<[number, number, number]>, name: string): Terrain =>
    (x, y, z) =>
      cells.some((cell) => cell[0] === x && cell[1] === y && cell[2] === z) ? name : undefined;
  const staysUp = ({ result, y, touched }: Awaited<ReturnType<typeof trip>>, why: string) => {
    expect([...touched]).toEqual([]);
    expect(y).toBe(69);
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toContain(why);
  };

  const beside: Array<[string, string, [number, number, number]]> = [];
  for (const climb of [LADDER, VINE])
    for (const name of ["lava", "fire"])
      for (const y of [64, 66, 67, 68]) beside.push([climb, name, [3, y, 0]]);
  beside.push([LADDER, "lava", [4, 66, 1]], [LADDER, "lava", [3, 66, -1]]);
  it.each(beside)(
    "does not climb down %s past %s at %j",
    async (climb, name, cell) => {
      staysUp(await downTo(climb, at([cell], name)), `the way down at 4 68 0 passes ${name}`);
    },
    40_000,
  );

  it.each([LADDER, VINE])(
    "does not climb down %s into a field of cactus",
    async (climb) => {
      const field: Terrain = (x, y, z) =>
        y === 64 && x < 5 && x > -8 && Math.abs(z) < 8 && !(x === 4 && z === 0)
          ? "cactus"
          : undefined;
      staysUp(await downTo(climb, field), "passes cactus");
    },
    40_000,
  );

  it("does not climb down onto a cactus under the last rung", async () => {
    staysUp(await downTo(VINE, at([[4, 64, 0]], "cactus")), "ends on cactus");
  }, 40_000);

  it("climbs down into shallow water", async () => {
    const pool: Terrain = (x, y) => (y === 63 && x < 5 ? "water" : undefined);
    const shallow = await downTo(LADDER, (x, y, z) =>
      x < 5 && x > 0 && y === 63 ? pool(x, y, z) : undefined,
    );
    expect(shallow.result).toMatchObject({ success: true });
  }, 40_000);

  it("does not climb down into deep water", async () => {
    const pool: Terrain = (x, y) => (y < 65 && y > 50 && x < 5 ? "water" : undefined);
    staysUp(await downTo(LADDER, pool), "deep water");
  }, 40_000);

  it.each<[string, Terrain]>([
    ["ends above a deadly drop", (x, y) => (x < 5 && y < 66 && y > 40 ? "air" : undefined)],
    [
      "has two broken rungs",
      at(
        [
          [4, 66, 0],
          [4, 65, 0],
        ],
        "air",
      ),
    ],
  ])(
    "does not start down a ladder that %s",
    async (_name, more) => {
      staysUp(await downTo(LADDER, more), "the way down at 4 68 0");
    },
    40_000,
  );

  it("climbs down over one missing rung, which is no real fall", async () => {
    const down = await downTo(LADDER, at([[4, 66, 0]], "air"));
    expect(down.result).toMatchObject({ success: true });
    expect(down.longestFall).toBeLessThan(3);
  }, 40_000);

  it("gets off half-way at a ledge above lava", async () => {
    const ledge: Terrain = (x, y) =>
      y === 66 && x < 4 && x > -3 ? "stone" : x < 5 && y === 64 ? "lava" : undefined;
    const world = await trip(
      (x, y, z) => ledge(x, y, z) ?? cliff(LADDER)(x, y, z),
      [7.5, 69, 0.5],
      [0, 67, 0],
    );
    expect(world.result).toMatchObject({ success: true });
    expect([...world.touched]).toEqual([]);
  }, 40_000);

  /** Half-way down 15 rungs, lava comes to the foot. What the body does then, and for 5 seconds after its trip. */
  async function lavaBelow(climb: string, during: { abort: boolean; unseen?: boolean }) {
    const world = landWorld(
      field((x, y, z) => {
        if (x === 4 && z === 0 && y >= 64 && y <= 78) return climb;
        return x >= 5 && y < 79 ? "stone" : undefined;
      }),
      [7.5, 79, 0.5],
    );
    const { bot } = world;
    const cancel = new AbortController();
    const onTick = () => {
      if (bot.entity.position.y >= 74) return;
      bot.removeListener("physicsTick", onTick);
      const { emit } = bot;
      // The trip learns of it late, as on a busy machine, and goes on for a while.
      if (during.unseen) bot.emit = () => true;
      world.set(4, 64, 0, "lava");
      world.set(3, 64, 0, "lava");
      bot.emit = emit;
      if (during.abort) cancel.abort();
    };
    bot.on("physicsTick", onTick);
    const result = await moveToPosition(
      bot,
      { x: 0, y: 64, z: 0 },
      { range: 1, timeoutMs: 15_000, signal: cancel.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return { world, result };
  }

  it.each([
    [LADDER, false],
    [LADDER, true],
    [VINE, false],
  ])(
    "holds on to %s when lava comes in below, called off: %s",
    async (climb, abort) => {
      const { world, result } = await lavaBelow(climb, { abort });
      const { bot, stats } = world;
      expect(result.success).toBe(false);
      expect([...stats.touched]).toEqual([]);
      expect(bot.entity.position.y).toBeGreaterThan(66);
      // From there it can still go back up, and does not sneak any more.
      const up = await moveToPosition(bot, { x: 7, y: 79, z: 0 }, { range: 1, timeoutMs: 15_000 });
      world.close();
      expect(up).toMatchObject({ success: true });
      expect(bot.getControlState("sneak")).toBe(false);
    },
    60_000,
  );

  it("lets go again once the way down is safe", async () => {
    const { world } = await lavaBelow(LADDER, { abort: false });
    world.set(4, 64, 0, LADDER);
    world.set(3, 64, 0, "air");
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    const { y } = world.bot.entity.position;
    world.close();
    expect(world.bot.getControlState("sneak")).toBe(false);
    expect(y).toBe(64);
  }, 60_000);

  it.each([LADDER, VINE])(
    "is not pushed off %s by a trip that learns late of the lava below",
    async (climb) => {
      const { world, result } = await lavaBelow(climb, { abort: false, unseen: true });
      world.close();
      expect(result.success).toBe(false);
      expect([...world.stats.touched]).toEqual([]);
      expect(world.bot.entity.position.y).toBeGreaterThan(73.8);
    },
    60_000,
  );

  const trapped = [LADDER, VINE].flatMap((climb) =>
    (["a roof over it", "rungs missing above", "nothing in the way up"] as const).map(
      (above) => [climb, above] as const,
    ),
  );
  it.each(trapped)(
    "is no lower after trips that fail on %s, with lava below and %s",
    async (climb, above) => {
      const { world } = await lavaBelow(climb, { abort: false });
      const { bot, stats } = world;
      if (above === "a roof over it") world.set(4, 78, 0, "stone");
      if (above === "rungs missing above") for (const y of [76, 77, 78]) world.set(4, y, 0, "air");
      const to = above === "nothing in the way up" ? { x: 0, y: 64, z: 0 } : { x: 7, y: 79, z: 0 };
      const { y } = bot.entity.position;
      for (let trips = 0; trips < 3; trips += 1) {
        const result = await moveToPosition(bot, to, { range: 1, timeoutMs: 8_000 });
        expect(result.success).toBe(false);
        expect(bot.entity.position.y).toBeGreaterThan(y - 0.01);
      }
      world.close();
      expect([...stats.touched]).toEqual([]);
    },
    60_000,
  );

  /** The body holds on, and lava comes in right below it. Then it wants to go back up. */
  async function upFromLava(climb: string, change: (world: LandWorld, y: number) => void) {
    const { world } = await lavaBelow(climb, { abort: false });
    const { bot, stats } = world;
    const { y } = bot.entity.position;
    world.set(4, Math.floor(y) - 1, 0, "lava");
    change(world, Math.floor(y));
    const result = await moveToPosition(
      bot,
      { x: 7, y: 79, z: 0 },
      { range: 1, timeoutMs: 10_000 },
    );
    world.close();
    return { result, lost: y - bot.entity.position.y, touched: [...stats.touched] };
  }

  it.each([LADDER, VINE])(
    "climbs back up %s with lava right below it",
    async (climb) => {
      const up = await upFromLava(climb, () => undefined);
      expect(up.result).toMatchObject({ success: true });
      expect(up.touched).toEqual([]);
    },
    60_000,
  );

  it("does not climb a vine away from lava past fire", async () => {
    const up = await upFromLava(VINE, (world, y) => world.set(3, y + 3, 0, "fire"));
    expect(up.result.success).toBe(false);
    expect(up.lost).toBeLessThan(0.01);
    expect(up.touched).toEqual([]);
  }, 60_000);

  /** On its way up, with its feet at y 69, something comes in above its head: 0.2 blocks above it, or a block more. */
  async function dangerAbove(climb: string, name: string, y: number, also: "" | "below" | "late") {
    const world = landWorld(
      field((x, yy, z) => {
        if (x === 4 && z === 0 && yy >= 64 && yy <= 78) return climb;
        return x >= 5 && yy < 79 ? "stone" : undefined;
      }),
      OUTSIDE,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const { bot, stats } = world;
    let from = 0;
    const onTick = () => {
      if (bot.entity.position.y < 69) return;
      bot.removeListener("physicsTick", onTick);
      from = bot.entity.position.y;
      const { emit } = bot;
      // The trip learns of it late, as on a busy machine, and goes on for a while.
      if (also === "late") bot.emit = () => true;
      world.set(4, y, 0, name);
      if (also === "below") for (const x of [3, 4]) world.set(x, 64, 0, "lava");
      bot.emit = emit;
    };
    bot.on("physicsTick", onTick);
    const result = await moveToPosition(
      bot,
      { x: 7, y: 79, z: 0 },
      { range: 1, timeoutMs: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    world.close();
    return { result, touched: [...stats.touched], lost: from - bot.entity.position.y };
  }

  const above = [LADDER, VINE].flatMap((climb) =>
    ["lava", "fire"].flatMap((name) =>
      [71, 72].flatMap((y) =>
        (y === 71 ? (["", "below", "late"] as const) : (["late"] as const)).map(
          (also) => [climb, name, y, also] as const,
        ),
      ),
    ),
  );
  it.each(above)(
    "stops on %s below %s that comes in at y %i above it (%s)",
    async (climb, name, y, also) => {
      const up = await dangerAbove(climb, name, y, also);
      expect(up.result.success).toBe(false);
      expect(up.touched).toEqual([]);
      // Down is safe ground, unless there is lava too.
      if (also === "below") expect(up.lost).toBeLessThan(0.01);
      else expect(up.lost).toBeGreaterThan(4.9);
    },
    60_000,
  );

  /** Climbs 15 rungs. Something comes in once its feet are at `at`. How many ticks the body touches it, and where it ends. */
  async function comesIn(
    climb: string,
    at: number,
    cell: (feet: number) => Spot,
    name: string,
    late: boolean,
  ) {
    const world = landWorld(
      field((x, y, z) => {
        if (x === 4 && z === 0 && y >= 64 && y <= 78) return climb;
        return x >= 5 && y < 79 ? "stone" : undefined;
      }),
      OUTSIDE,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const { bot } = world;
    let contact = 0;
    let highest = 0;
    let there: Spot | undefined;
    bot.on("physicsTick", () => {
      const { x, y, z } = bot.entity.position;
      if (!there) {
        if (y < at) return;
        there = cell(y);
        const { emit } = bot;
        if (late) bot.emit = () => true;
        world.set(...there, name);
        bot.emit = emit;
      }
      highest = Math.max(highest, y);
      const [cx, cy, cz] = there;
      const beside = Math.abs(x - cx - 0.5) < 0.799 && Math.abs(z - cz - 0.5) < 0.799;
      if (beside && y < cy + 1 && y + 1.79 >= cy) contact += 1;
    });
    const result = await moveToPosition(
      bot,
      { x: 7, y: 79, z: 0 },
      { range: 1, timeoutMs: 15_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    world.close();
    return { result, contact, rose: highest - at, y: bot.entity.position.y };
  }

  const atHead = [LADDER, VINE].flatMap((climb) =>
    ["lava", "fire"].flatMap((name) =>
      [69.05, 69.4, 69.9].flatMap((at) =>
        [false, true].map((late) => [climb, name, at, late] as const),
      ),
    ),
  );
  it.each(atHead)(
    "gets down %s out of %s at its head, feet at %f, learned late: %s",
    async (climb, name, at, late) => {
      const head = (feet: number): Spot => [4, Math.floor(feet + 1.8), 0];
      const up = await comesIn(climb, at, head, name, late);
      expect(up.result.success).toBe(false);
      // There is up to a block to go, at 0.15 blocks a tick, and at 0.04 with the feet in lava.
      expect(up.contact).toBeLessThan(name === "lava" ? 30 : 20);
      // No further into it than the tick on which it came.
      expect(up.rose).toBeLessThan(0.3);
      expect(up.y).toBe(64);
    },
    60_000,
  );

  it.each(
    [LADDER, VINE].flatMap((climb) =>
      [77.5, 78.2, 78.7].flatMap((at) => [false, true].map((late) => [climb, at, late] as const)),
    ),
  )(
    "does not get off %s into lava on the ledge above, feet at %f, learned late: %s",
    async (climb, at, late) => {
      const up = await comesIn(climb, at, () => [5, 79, 0], "lava", late);
      expect(up.result.success).toBe(false);
      expect(up.contact).toBe(0);
    },
    60_000,
  );
});
