/** Ways a trip on land used to go wrong or end without a usable reason, with the installed physics. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { moveToPosition } from "./pathing.js";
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
