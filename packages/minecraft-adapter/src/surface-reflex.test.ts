/** Smoke test 7: Atlas stood on the bottom of a pond, two deep, until it drowned. Run on Mineflayer's own physics. */
import { Vec3 } from "vec3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installModernMovement } from "./movement-sync.js";
import { navigationBackend } from "./navigation.js";
import { installSurfaceReflex, isSurfacing, waitUntilAshore } from "./surface-reflex.js";
import { realPhysicsBody, smokeSevenPond, type BlockNameAt } from "./testing/real-physics.js";

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.useFakeTimers();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function body(nameAt: BlockNameAt, x: number, y: number, z: number) {
  const made = realPhysicsBody(nameAt, { x, y, z });
  cleanups.push(made.stop);
  installModernMovement(made.bot);
  installSurfaceReflex(made.bot);
  const dry = () => {
    const p = made.bot.entity.position;
    return (
      made.bot.entity.onGround &&
      made.bot.blockAt(p)?.name !== "water" &&
      made.bot.blockAt(p.offset(0, -0.5, 0))?.boundingBox === "block"
    );
  };
  return { ...made, dry };
}
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1_000);

/** A round pool: `depth` of water with its surface block at y 62, and ground whose top block is at y 62 + `bank`. */
const pool =
  (depth: number, bank: number, extra?: (x: number, y: number, z: number) => string | undefined) =>
  (x: number, y: number, z: number) => {
    const own = extra?.(x, y, z);
    if (own) return own;
    if (Math.hypot(x, z) <= 4) return y > 62 ? "air" : y > 62 - depth ? "water" : "stone";
    return y <= 62 + bank ? "dirt" : "air";
  };

describe("a body under water", () => {
  it("leaves the pond of smoke test 7, from where Atlas drowned", async () => {
    const { bot, stats, dry } = body(smokeSevenPond, -7.7, 61, 3.5);
    await seconds(30);
    expect(stats.drownings).toBe(0);
    expect(stats.longestUnder).toBeLessThan(60);
    expect(dry()).toBe(true);
    expect(isSurfacing(bot)).toBe(false);
  });

  it.each([
    ["a bank level with the water", pool(3, 0)],
    ["deep water", pool(20, 0)],
    [
      "banks one block above the water, with one low place",
      pool(3, 1, (x, y, z) => (x === 5 && z === 0 && y === 63 ? "air" : undefined)),
    ],
    [
      "banks two blocks above the water, with one low place",
      pool(3, 2, (x, y, z) => (x === 5 && z === 0 && y >= 63 ? "air" : undefined)),
    ],
    [
      "a roof with one hole at the far side",
      pool(3, 0, (x, y, z) =>
        y === 63 && Math.hypot(x, z) <= 5 && !(x >= 3 && z === 0) ? "stone" : undefined,
      ),
    ],
  ] as Array<[string, BlockNameAt]>)("gets ashore unharmed: %s", async (_name, world) => {
    const { stats, dry } = body(world, -2.5, 60, 0.5);
    await seconds(30);
    expect(stats.drownings).toBe(0);
    expect(dry()).toBe(true);
  });

  it.each([1, 2])("keeps its head above water when every bank is %i higher", async (bank) => {
    const { bot, stats } = body(pool(3, bank), 0.5, 60, 0.5);
    await seconds(60);
    expect(stats.drownings).toBe(0);
    expect(isSurfacing(bot)).toBe(true);
  });

  it.each([
    [20, 0],
    [16, -14],
  ])("finds the one low shore of a deep lake %i wide each way, from x = %i", async (radius, x) => {
    const lake: BlockNameAt = (cx, y, cz) => {
      if (Math.hypot(cx, cz) <= radius) return y > 62 ? "air" : y > 47 ? "water" : "stone";
      const low = cx > 0 && Math.abs(cz) <= 1;
      return y <= (low ? 62 : 64) ? "dirt" : "air";
    };
    const { stats, dry } = body(lake, x + 0.5, 61, 0.5);
    await seconds(40);
    expect(stats.drownings).toBe(0);
    expect(dry()).toBe(true);
  });

  it("gets out at 2 health with its air gone, before it drowns", async () => {
    const { bot, stats, setAir, dry } = body(smokeSevenPond, -7.7, 61, 3.5);
    bot.health = 2;
    setAir(20);
    await seconds(20);
    expect(stats.died).toBe(false);
    expect(dry()).toBe(true);
  });

  it("gets out while something keeps hitting it", async () => {
    const { stats, hurt, push, dry } = body(pool(4, 0), 0.5, 59, 0.5);
    for (let hit = 0; hit < 6; hit += 1) {
      push(hit % 2 ? 0.4 : -0.4, -0.2, 0.3);
      hurt(1);
      await seconds(0.5);
    }
    await seconds(25);
    expect(stats.drownings).toBe(0);
    expect(dry()).toBe(true);
  });

  it("does not choose a shore of lava, fire or magma", async () => {
    const visited = new Set<string>();
    const world = pool(3, 0, (x, y) => (x <= -5 && y === 62 ? "magma_block" : undefined));
    const { bot, dry } = body(world, -3.5, 60, 0.5);
    bot.on(
      "physicsTick",
      () => void visited.add(bot.blockAt(bot.entity.position.offset(0, -0.5, 0))!.name),
    );
    await seconds(30);
    expect(dry()).toBe(true);
    expect(visited).not.toContain("magma_block");
  });

  it("is not steered or stopped by anything else until it is ashore", async () => {
    const { bot, stats, dry } = body(pool(4, 0), 0.5, 59, 0.5);
    bot.on("physicsTick", () => {
      if (!isSurfacing(bot)) return;
      bot.clearControlStates();
      bot.setControlState("back", true);
      void bot.look(1, 1, true);
    });
    await seconds(1.5);
    expect(isSurfacing(bot)).toBe(true);
    const ashore = waitUntilAshore(bot, 60_000);
    await seconds(25);
    expect(await ashore).toBe(true);
    expect(stats.drownings).toBe(0);
    expect(dry()).toBe(true);
    // Its keys are free again.
    bot.setControlState("forward", true);
    expect(bot.getControlState("forward")).toBe(true);
  });
});

describe("a walk that ends in deep water", () => {
  it("is refused at the far bank by the hazard check, and the body still gets out", async () => {
    const moat: BlockNameAt = (x, y) =>
      Math.abs(x) <= 4 ? (y > 62 ? "air" : y > 60 ? "water" : "stone") : y <= 62 ? "dirt" : "air";
    const { bot, stats, dry } = body(moat, -5.5, 63, 0.5);
    const walk = navigationBackend().navigateToPosition(
      bot,
      { x: 6, y: 63, z: 0 },
      { range: 1, timeoutMs: 20_000 },
    );
    await seconds(45);
    // The guard stands as it is. Whatever it answers, the body must not stay on the bottom.
    expect(await walk).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    expect(stats.drownings).toBe(0);
    expect(dry()).toBe(true);
  });
});

describe("a body that is not in trouble", () => {
  it("wades through a ditch to where it was going, without the reflex", async () => {
    const ditch: BlockNameAt = (x, y) =>
      Math.abs(x) <= 4 ? (y > 62 ? "air" : y > 61 ? "water" : "stone") : y <= 62 ? "dirt" : "air";
    const { bot, stats } = body(ditch, -5.5, 63, 0.5);
    let took = false;
    bot.on("physicsTick", () => {
      took ||= isSurfacing(bot);
    });
    const walk = navigationBackend().navigateToPosition(
      bot,
      { x: 6, y: 63, z: 0 },
      { range: 1, timeoutMs: 20_000 },
    );
    await seconds(22);
    expect(await walk).toMatchObject({ success: true });
    expect(took).toBe(false);
    expect(stats.eyesUnder).toBe(0);
  });

  it("may stand in water that leaves its eyes free", async () => {
    const { bot, stats } = body(pool(1, 0), 0.5, 62, 0.5);
    await seconds(20);
    expect(isSurfacing(bot)).toBe(false);
    expect(stats.drownings).toBe(0);
  });
});

describe("a mob at the nearest shore", () => {
  const at = (made: ReturnType<typeof body>, name: string, x: number, z: number) =>
    void ((made.bot.entities as Record<number, unknown>)[7] = {
      id: 7,
      name,
      position: new Vec3(x, 63, z),
    });
  const lake = pool(3, 0);
  /** Low ground in the west and far away in the east; everything else is too high. */
  const channel = (x: number, y: number, z: number) => {
    if (Math.abs(z) <= 1 && x >= -4 && x <= 25) return y > 62 ? "air" : y > 59 ? "water" : "stone";
    return y <= 62 + (Math.abs(z) <= 1 ? 0 : 2) ? "dirt" : "air";
  };

  it.each(["zombie", "drowned"])("%s: takes the other shore, about as near", async (name) => {
    const made = body(lake, -1.5, 60, 0.5);
    at(made, name, -5.5, 0.5);
    await seconds(20);
    expect(made.dry()).toBe(true);
    const p = made.bot.entity.position;
    expect(Math.hypot(p.x + 5.5, p.z - 0.5)).toBeGreaterThan(5);
    expect(made.stats.drownings).toBe(0);
  });

  it.each([
    ["a cow does not matter", "cow", lake],
    ["the other shore is much further", "zombie", channel],
  ] as const)("takes the nearest shore all the same: %s", async (_why, name, world) => {
    const made = body(world, -1.5, 60, 0.5);
    at(made, name, -6.5, 0.5);
    await seconds(20);
    expect(made.dry()).toBe(true);
    expect(made.bot.entity.position.x).toBeLessThan(-3);
  });

  it("is not kept in the water by a zombie that follows along the bank", async () => {
    const made = body(lake, -1.5, 60, 0.5);
    at(made, "zombie", -5.5, 0.5);
    const mob = made.bot.entities[7]!.position;
    const timer = setInterval(() => {
      const { x, z } = made.bot.entity.position;
      const far = Math.hypot(x, z) || 1;
      mob.x = (x / far) * 5.5;
      mob.z = (z / far) * 5.5;
    }, 50);
    cleanups.push(() => clearInterval(timer));
    await seconds(40);
    expect(made.dry()).toBe(true);
    expect(made.stats.drownings).toBe(0);
  });
});
