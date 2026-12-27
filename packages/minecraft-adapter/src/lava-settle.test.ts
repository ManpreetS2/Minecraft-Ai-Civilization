/** The reflex lets go of the body as soon as it is safe, and takes it again only for a new danger. */
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLavaReflex, isLeavingLava, type LavaEscape } from "./lava-reflex.js";
import { installModernMovement } from "./movement-sync.js";
import { installSurfaceReflex } from "./surface-reflex.js";
import { field, landWorld } from "./testing/land-world.js";
import { lavaServer } from "./testing/lava-server.js";

// A clock of its own, for the timers and for Mineflayer's physics: the machine's speed does not matter.
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The same numbers from 0 to 1 every time. */
function numbers(seed: number): () => number {
  let last = seed * 7_919 + 13;
  return () => (last = (last * 48_271) % 2_147_483_647) / 2_147_483_647;
}

type Trial = { uneven?: boolean; pushed?: boolean; floor?: string };

async function escape(seed: number, nether: boolean, trial: Trial = {}) {
  const { uneven = false, pushed = false, floor = "grass_block" } = trial;
  const next = numbers(seed);
  next();
  const at = () => 0.2 + next() * 0.6;
  const world = landWorld(
    field((_x, y) => (y === 63 ? floor : undefined)),
    [at(), 64, at()],
  );
  const { bot } = world;
  installModernMovement(bot);
  installSurfaceReflex(bot);
  const escapes: LavaEscape[] = [];
  installLavaReflex(bot, (one) => escapes.push(one));
  const lava = lavaServer(world, { nether });
  /** Uneven: now and then the timers come up to 0.2 s late, and Mineflayer catches up in one go. */
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += 50) {
      if (uneven && next() < 0.2) vi.setSystemTime(Date.now() + Math.floor(next() * 200));
      await vi.advanceTimersByTimeAsync(50);
    }
  };
  const [hitAt, hitTo] = [1 + Math.floor(next() * 25), next() * 2 * Math.PI];
  let held = 0;
  let longest = 0;
  bot.on("physicsTick", () => {
    held = isLeavingLava(bot) ? held + 1 : 0;
    longest = Math.max(longest, held);
    if (pushed && escapes.length === 0 && held === hitAt)
      world.push(Math.cos(hitTo) * 0.4, 0.36, Math.sin(hitTo) * 0.4);
  });
  await pass(500);
  const turn = next() * 2 * Math.PI;
  const far = nether ? 4 : 2;
  lava.put(Math.round(Math.cos(turn) * far), 64, Math.round(Math.sin(turn) * far), "lava");
  await pass(9_000);
  const first = escapes.length;
  const free = !isLeavingLava(bot);
  // Nothing new happens, so it leaves the body alone, and the keys work again.
  await pass(4_000);
  const again = escapes.length - first;
  bot.setControlState("sneak", true);
  const keys = bot.getControlState("sneak");
  bot.setControlState("sneak", false);
  // More lava, to the side of where the first came from, is a new danger.
  const { x, z } = bot.entity.position.floored();
  const side = turn + Math.PI / 2;
  lava.put(x + Math.round(Math.cos(side) * far), 64, z + Math.round(Math.sin(side) * far), "lava");
  await pass(4_000);
  const later = escapes.length - first - again;
  lava.stop();
  world.close();
  return {
    seed,
    results: [...new Set(escapes.map(({ result }) => result))],
    burned: lava.burned,
    quick: longest < 60,
    free,
    again,
    keys,
    answersNewLava: later > 0,
  };
}

const good = {
  results: ["safe"],
  burned: 0,
  quick: true,
  free: true,
  again: 0,
  keys: true,
  answersNewLava: true,
};

// Each row holds places from which it used to step to and fro at the end for up to 15 seconds.
it.each<[string, boolean, Trial, number[]]>([
  ["in the Nether", true, {}, [0, 1, 11, 15, 25, 28]],
  ["in the Nether, with uneven ticks", true, { uneven: true }, [0, 1, 19, 23, 26, 37]],
  ["in the Nether, pushed on its way", true, { pushed: true }, [0, 1, 11, 16, 31, 38]],
  ["in the Overworld", false, {}, [0, 1, 7, 13, 15, 17]],
  ["in the Overworld, with uneven ticks", false, { uneven: true }, [0, 1, 3, 8, 17, 28]],
  ["in the Overworld, pushed on its way", false, { pushed: true }, [0, 1, 4, 10, 15, 73]],
  ["on ice", true, { floor: "ice" }, [2, 9, 13, 25]],
])(
  "%s it lets go once it is safe",
  async (_name, nether, trial, seeds) => {
    for (const seed of seeds)
      expect.soft(await escape(seed, nether, trial)).toEqual({ seed, ...good });
  },
  60_000,
);

/** A body on open ground, its reflex, and the lava, after `wait` ms. */
async function open(x: number, z: number, nether: boolean, wait: number, floor?: string) {
  const world = landWorld(
    field((_x, y) => (y === 63 ? floor : undefined)),
    [x, 64, z],
  );
  installModernMovement(world.bot);
  installSurfaceReflex(world.bot);
  const escapes: LavaEscape[] = [];
  installLavaReflex(world.bot, (one) => escapes.push(one));
  const lava = lavaServer(world, { nether });
  await vi.advanceTimersByTimeAsync(wait);
  return { world, bot: world.bot, escapes, lava };
}

it("in the Nether it takes the least dangerous way when none is quite safe", async () => {
  // Lava poured right beside it, which spreads on in half a second.
  const places: [x: number, z: number, lavaX: number, lavaZ: number, wait: number][] = [
    [0.15, 0.15, 1, 0, 550],
    [0.38, 0.38, 1, 0, 550],
    [0.85, 0.62, -1, 0, 500],
    [0.85, 0.15, 0, 1, 500],
    [0.38, 0.62, 0, -1, 500],
  ];
  for (const [x, z, lavaX, lavaZ, wait] of places) {
    const { world, lava } = await open(x, z, true, wait);
    lava.put(lavaX, 64, lavaZ, "lava");
    await vi.advanceTimersByTimeAsync(6_000);
    lava.stop();
    world.close();
    // One touch at most, from lava that is there before anybody could be gone. It used to stay, and died.
    expect.soft(lava.health, `from ${x} ${z}`).toBeGreaterThanOrEqual(16);
  }
}, 60_000);

it("with lava on every side it wades out rather than stand in it", async () => {
  const { world, bot, lava } = await open(0.5, 0.5, false, 500);
  for (const x of [-1, 0, 1]) for (const z of [-1, 0, 1]) lava.put(x, 64, z, "lava");
  await vi.advanceTimersByTimeAsync(1_500);
  const { x, z } = bot.entity.position;
  lava.stop();
  world.close();
  expect(Math.hypot(x - 0.5, z - 0.5)).toBeGreaterThan(0.6);
}, 60_000);

it("pushed out of the danger, it does not call itself safe while it still slides", async () => {
  const places: [x: number, z: number, lavaX: number, at: number, turn: number, wait: number][] = [
    [0.5, 0.675, 2, 3, 14, 700],
    [0.15, 0.5, -2, 5, 28, 650],
    [0.675, 0.85, -2, 4, 45, 500],
  ];
  for (const [x, z, lavaX, at, turn, wait] of places) {
    const { world, bot, escapes, lava } = await open(x, z, false, wait);
    let held = 0;
    let end: { off: number; speed: number } | undefined;
    bot.on("physicsTick", () => {
      if (escapes.length > 0 && !end) {
        const { position, velocity } = bot.entity;
        const aside = (v: number) => Math.abs(v - Math.floor(v) - 0.5);
        end = {
          off: Math.max(aside(position.x), aside(position.z)),
          speed: Math.hypot(velocity.x, velocity.z),
        };
      }
      if (!isLeavingLava(bot) || escapes.length > 0) return;
      held += 1;
      const angle = turn * 2.39996;
      if (held === at) world.push(Math.cos(angle) * 0.4, 0.36, Math.sin(angle) * 0.4);
    });
    lava.put(lavaX, 64, 0, "lava");
    await vi.advanceTimersByTimeAsync(9_000);
    lava.stop();
    world.close();
    expect.soft(escapes.map(({ result }) => result)).toEqual(["safe"]);
    expect.soft(end!.off).toBeLessThan(0.2);
    expect.soft(end!.speed).toBeLessThan(0.03);
  }
}, 60_000);

it("on ice it goes on until a knock does not throw it back into the lava", async () => {
  // It used to brake early on the last cell, and that cell was right beside the lava.
  type Place = [x: number, z: number, lavaX: number, lavaZ: number, turn: number, at: number];
  const places: Place[] = [
    [0.5697, 0.3835, 1, -1, 0.2103, 54],
    [0.3382, 0.4154, -1, 0, 2.7442, 19],
    [0.1835, 0.1969, 2, 1, 0.5756, 7],
    [0.3393, 0.4345, 0, 2, 1.7512, 47],
    [0.7352, 0.7932, 1, -2, 5.0156, 39],
    [0.3489, 0.6067, 2, -1, 5.3809, 53],
  ];
  for (const [x, z, lavaX, lavaZ, turn, at] of places) {
    const { world, bot, lava } = await open(x, z, false, 500, "ice");
    let ticks = 0;
    bot.on("physicsTick", () => {
      if (ticks === 0 && !isLeavingLava(bot)) return;
      ticks += 1;
      if (ticks === at) world.push(Math.cos(turn) * 0.4, 0.36, Math.sin(turn) * 0.4);
    });
    lava.put(lavaX, 64, lavaZ, "lava");
    await vi.advanceTimersByTimeAsync(9_000);
    lava.stop();
    world.close();
    expect.soft(lava.health, `from ${x} ${z}`).toBeGreaterThan(0);
  }
}, 60_000);
