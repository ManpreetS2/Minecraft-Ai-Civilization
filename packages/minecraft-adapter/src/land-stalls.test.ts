/** Ways a trip on land used to go wrong or end without a usable reason, with the installed physics. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moveToGetToBlock, moveToLookAtBlock, moveToPosition } from "./pathing.js";
import { arrivalAccepted, evaluateStepJump } from "./step-jump.js";
import { corridor, field, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];
const START: Spot = [0.5, 64, 0.5];
const target = (to: Spot) => ({ x: to[0], y: to[1], z: to[2] });

async function trip(
  terrain: Terrain,
  from: Spot,
  to: Spot,
  start?: (world: LandWorld) => void,
  timeoutMs = 15_000,
) {
  const world = landWorld(terrain, from);
  await new Promise((resolve) => setTimeout(resolve, 150));
  start?.(world);
  const result = await moveToPosition(world.bot, target(to), { range: 1, timeoutMs });
  world.close();
  return { result, ...world.stats };
}

describe.concurrent("getting out of a dip", () => {
  // A one-block hollow on top of a small mound, with a path off it to the east.
  const mound =
    (beyond: string, depth: number): Terrain =>
    (x, y, z) => {
      const top = x === 0 && z === 0 ? 64 : 65;
      if ((Math.abs(x) <= 1 && Math.abs(z) <= 1) || (z === 0 && x > 0))
        return y < top ? "stone" : "air";
      if (y >= 65) return "air";
      return y >= 65 - depth ? beyond : "stone";
    };
  it.each<[string, Terrain]>([
    ["a deep drop", mound("air", 25)],
    ["lava", mound("lava", 1)],
  ])(
    "does not hop over the edge into %s",
    async (_name, terrain) => {
      const { lowest, touched } = await trip(terrain, START, [8, 64, 0]);
      expect(lowest).toBe(64);
      expect([...touched]).toEqual([]);
    },
    20_000,
  );
});

describe.concurrent("blocks that have not loaded", () => {
  it("waits for them after a respawn, then goes", async () => {
    let loaded = false;
    const { result } = await trip(
      (_x, y) => (loaded ? (y < 64 ? "grass_block" : "air") : undefined),
      START,
      [8, 64, 0],
      (world) => {
        setTimeout(() => {
          loaded = true;
          world.reload();
        }, 1_000);
      },
    );
    expect(result).toMatchObject({ success: true });
  }, 20_000);

  it.each<[string, (x: number, z: number) => boolean, Spot]>([
    ["behind the body", (x) => x < 0, [8, 64, 0]],
    ["behind a diagonal way", (x, z) => x < 0 || z < 0, [6, 64, 6]],
  ])(
    "does not wait for what is %s",
    async (_name, missing, to) => {
      const { result } = await trip(
        (x, y, z) => (missing(x, z) ? undefined : y < 64 ? "grass_block" : "air"),
        START,
        to,
      );
      expect(result).toMatchObject({ success: true });
      expect(result.durationMs).toBeLessThan(3_000);
    },
    20_000,
  );

  it.each<[string, (x: number) => boolean]>([
    ["underfoot", (x) => x === 0],
    ["ahead", (x) => x > 0],
  ])(
    "still waits for what is %s",
    async (_name, missing) => {
      const { result } = await trip(
        (x, y) => (missing(x) ? undefined : y < 64 ? "grass_block" : "air"),
        START,
        [8, 64, 0],
      );
      expect(result).toMatchObject({ success: false, retryable: true });
      expect(result.success ? "" : result.error).toContain("has not loaded yet");
    },
    20_000,
  );

  it("says so when they never come, and that trying again makes sense", async () => {
    const { result } = await trip(() => undefined, START, [8, 64, 0]);
    expect(result).toMatchObject({
      success: false,
      retryable: true,
      error: expect.stringContaining("has not loaded yet"),
    });
  }, 20_000);

  it("goes on after a teleport to a place that loads a moment later", async () => {
    let loaded = false;
    const { result } = await trip(
      (x, y) => (x < -20 && !loaded ? undefined : y < 64 ? "grass_block" : "air"),
      START,
      [6, 64, 0],
      (world) => {
        setTimeout(() => world.teleport(-24.5, 64, 0.5), 500);
        setTimeout(() => {
          loaded = true;
          world.reload();
        }, 1_800);
      },
      25_000,
    );
    expect(result).toMatchObject({ success: true });
  }, 30_000);
});

describe("a trip that cannot go on", () => {
  it("ends at once when the body dies on the way", async () => {
    const { result } = await trip(
      field(() => undefined),
      START,
      [20, 64, 0],
      (world) => {
        setTimeout(() => world.bot.emit("death"), 700);
      },
    );
    expect(result).toMatchObject({ success: false, code: "DEAD" });
    expect(result.durationMs).toBeLessThan(2_000);
  }, 20_000);

  /** The body dies `afterMs` into the trip and comes back somewhere else half a second later. */
  const dies = (afterMs: number) => (world: LandWorld) => {
    setTimeout(() => world.bot.emit("death"), afterMs);
    setTimeout(() => world.teleport(-10.5, 64, 0.5), afterMs + 500);
  };

  it.concurrent.each([100, 200, 400, 600, 800])(
    "ends when the body dies %i ms into hopping out of a dip",
    async (afterMs) => {
      const dip = field((x, y, z) => (x === 0 && y === 63 && z === 0 ? "air" : undefined));
      const { result } = await trip(dip, [0.5, 63, 0.5], [12, 64, 0], dies(afterMs));
      expect(result).toMatchObject({ success: false, code: "DEAD", retryable: false });
      expect(result.durationMs).toBeLessThan(afterMs + 1_500);
    },
    20_000,
  );

  it("ends when the body dies while it waits for the ground", async () => {
    const { result } = await trip(
      () => undefined,
      START,
      [8, 64, 0],
      (world) => {
        setTimeout(() => world.bot.emit("death"), 1_000);
      },
    );
    expect(result).toMatchObject({ success: false, code: "DEAD", retryable: false });
    expect(result.durationMs).toBeLessThan(2_000);
  }, 20_000);

  it.concurrent.each<[string, (world: LandWorld) => ReturnType<typeof moveToPosition>]>([
    ["to look at a block", ({ bot }) => moveToLookAtBlock(bot, { x: 5, y: 65, z: 0 })],
    ["to stand by a block", ({ bot }) => moveToGetToBlock(bot, { x: 5, y: 65, z: 0 })],
  ])(
    "ends when the body dies while it looks for another way %s",
    async (_name, go) => {
      // A closed box: the trip only tries again and again.
      const box = field((x, y, z) =>
        Math.max(Math.abs(x), Math.abs(z)) === 2 && y < 68 ? "stone" : undefined,
      );
      // In the turn it starts, and then on every tick for as long as it lasts, whatever the speed of the machine.
      let hasEnded = false;
      for (let tick = 0; !hasEnded && tick < 40; tick += 1) {
        const world = landWorld(box, START);
        await new Promise((resolve) => setTimeout(resolve, 150));
        let diedAt = 0;
        let ticks = 0;
        const die = () => {
          diedAt = Date.now();
          world.bot.emit("death");
          setTimeout(() => world.teleport(-10.5, 64, 0.5), 500);
        };
        world.bot.on("physicsTick", () => {
          ticks += 1;
          if (ticks === tick) die();
        });
        const trip = go(world);
        if (tick === 0) die();
        const result = await trip;
        hasEnded = diedAt === 0;
        const tookMs = Date.now() - diedAt;
        world.close();
        if (hasEnded) expect(tick).toBeGreaterThan(1);
        else {
          expect(result).toMatchObject({ success: false, code: "DEAD", retryable: false });
          expect(tookMs).toBeLessThan(1_500);
        }
      }
    },
    60_000,
  );

  it("does not set off after a death as it comes down", async () => {
    const world = landWorld(
      field(() => undefined),
      [0.5, 64.4, 0.5],
    );
    const { bot } = world;
    bot.entity.onGround = false;
    const trip = moveToPosition(bot, target([12, 64, 0]), { range: 1, timeoutMs: 10_000 });
    // On the very tick it lands: the trip has its answer, and has not begun to walk.
    const onTick = () => {
      if (!bot.entity.onGround) return;
      bot.removeListener("physicsTick", onTick);
      bot.emit("death");
      world.teleport(-10.5, 64, 0.5);
    };
    bot.on("physicsTick", onTick);
    const result = await trip;
    const { x } = bot.entity.position;
    world.close();
    expect(result).toMatchObject({ success: false, code: "DEAD", retryable: false });
    expect(result.durationMs).toBeLessThan(1_500);
    expect(x).toBe(-10.5);
  }, 20_000);

  it("does not wait for the ticks of a body that is dead", async () => {
    const world = landWorld(
      field(() => undefined),
      [0.5, 64.4, 0.5],
    );
    const { bot } = world;
    bot.entity.onGround = false;
    // As in the time between a death and the new life: no ticks come, and Mineflayer gives up after 5 seconds.
    bot.waitForTicks = () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout waiting")), 5_050));
    const trip = moveToPosition(bot, target([12, 64, 0]), { range: 1, timeoutMs: 20_000 });
    setTimeout(() => bot.emit("death"), 20);
    const result = await trip;
    world.close();
    expect(result).toMatchObject({ success: false, code: "DEAD", retryable: false });
    expect(result.durationMs).toBeLessThan(1_500);
  }, 60_000);

  it("leaves no listener behind", async () => {
    const world = landWorld(
      field(() => undefined),
      START,
    );
    const before = world.bot.listenerCount("death");
    await moveToPosition(world.bot, target([4, 64, 0]), { range: 1, timeoutMs: 10_000 });
    expect(world.bot.listenerCount("death")).toBe(before);
    world.close();
  }, 20_000);

  it("does not call the wall of a tunnel an obstacle ahead", () => {
    const { bot, close } = landWorld(
      corridor(() => undefined),
      START,
    );
    const decision = evaluateStepJump(bot, target([8, 64, 0]));
    close();
    expect(decision).toMatchObject({ ok: false, reason: "no one-block obstacle in heading" });
  });
});

describe("arriving", () => {
  it("counts standing on deep snow inside the cell that was asked for", async () => {
    const snow = field((x, y) => (x >= 3 && x <= 12 && y === 64 ? "snow[layers=8]" : undefined));
    const { result } = await trip(snow, START, [8, 64, 0]);
    expect(result).toMatchObject({ success: true });
  }, 20_000);

  it("still does not count a bump against a step as being on top of it", () => {
    expect(arrivalAccepted({ x: 0, y: 64.2, z: 0 }, { x: 0, y: 65, z: 0 }, 2)).toBe(false);
    expect(arrivalAccepted({ x: 0, y: 66, z: 0 }, { x: 0, y: 65, z: 0 }, 2)).toBe(false);
  });
});
