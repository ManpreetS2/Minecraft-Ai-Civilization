/** Lava that flows towards a body that stands still, on Mineflayer's own physics and the installed pathfinder. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setHomeRecords } from "./door-owners.js";
import {
  describeLavaEscape,
  installLavaReflex,
  onLavaEscape,
  waitUntilClearOfLava,
  type LavaEscape,
} from "./lava-reflex.js";
import { logMovement } from "./movement-log.js";
import { installModernMovement } from "./movement-sync.js";
import { installSurfaceReflex } from "./surface-reflex.js";
import { corridor, field, landWorld, type Terrain } from "./testing/land-world.js";
import { lavaServer } from "./testing/lava-server.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

type Spot = [number, number, number];
const seconds = (n: number) => new Promise((resolve) => setTimeout(resolve, n * 1_000));

async function stand(terrain: Terrain, at: Spot, options: Parameters<typeof lavaServer>[1] = {}) {
  const world = landWorld(terrain, at);
  const { bot } = world;
  installModernMovement(bot);
  installSurfaceReflex(bot);
  const escapes: LavaEscape[] = [];
  installLavaReflex(bot, (escape) => escapes.push(escape));
  const lava = lavaServer(world, options);
  await seconds(0.3);
  let travelled = 0;
  let last = bot.entity.position.clone();
  bot.on("physicsTick", () => {
    travelled += Math.hypot(bot.entity.position.x - last.x, bot.entity.position.z - last.z);
    last = bot.entity.position.clone();
  });
  const stop = () => {
    lava.stop();
    world.close();
  };
  return { world, bot, escapes, lava, moved: () => travelled, stop };
}
const START: Spot = [0.5, 64, 0.5];

describe.concurrent("lava is about to reach a body that stands still", () => {
  it.each<[string, Terrain, Spot, boolean]>([
    ["over open ground", field(() => undefined), [2, 64, 0], false],
    ["right beside it", field(() => undefined), [1, 64, 0], false],
    ["from above", field(() => undefined), [0, 68, 0], false],
    [
      "down a slope",
      field((x, y) => (x >= 1 && y === 64 ? "stone" : undefined)),
      [2, 65, 0],
      false,
    ],
    ["in a passage", corridor(() => undefined), [2, 64, 0], false],
    ["in the Nether", field(() => undefined), [4, 64, 0], true],
    ["over carpets", field((_x, y) => (y === 64 ? "white_carpet" : undefined)), [2, 64, 0], false],
    ["over repeaters", field((_x, y) => (y === 64 ? "repeater" : undefined)), [2, 64, 0], false],
  ])(
    "%s: it walks to safe ground in time",
    async (_name, terrain, source, nether) => {
      const t = await stand(terrain, START, { nether });
      t.lava.put(...source, "lava");
      await seconds(9);
      t.stop();
      expect(t.lava.burned).toBe(0);
      expect(t.escapes.map((e) => e.result)).toContain("safe");
      expect(t.escapes.length).toBeLessThanOrEqual(nether ? 3 : 2);
      expect(t.escapes[0]).toMatchObject({
        danger: "lava",
        touched: false,
        from: { x: 0, y: 64, z: 0 },
      });
      expect(t.bot.blockAt(t.bot.entity.position)?.name).not.toBe("lava");
    },
    20_000,
  );

  it("also when a block that held it back is gone", async () => {
    const wall: Terrain = field((x, y) =>
      x === 1 && y < 67 ? "stone" : x > 1 && y < 66 ? "lava" : undefined,
    );
    const t = await stand(wall, START);
    await seconds(1.5);
    expect(t.moved()).toBeLessThan(0.05);
    t.lava.put(1, 64, 0, "air");
    await seconds(6);
    t.stop();
    expect(t.lava.burned).toBe(0);
    expect(t.escapes.at(-1)?.result).toBe("safe");
  }, 20_000);

  it("stops whatever runs, closes a window only when it stays open, and nobody else steers it meanwhile", async () => {
    const t = await stand(
      field(() => undefined),
      START,
    );
    const closed = vi.fn(() => void Object.assign(t.bot, { currentWindow: null }));
    Object.assign(t.bot, { currentWindow: { id: 1 }, closeWindow: closed });
    const told = vi.fn();
    onLavaEscape(t.bot, told);
    t.bot.on("physicsTick", () => t.bot.setControlState("sneak", true));
    t.lava.put(2, 64, 0, "lava");
    await seconds(0.8);
    expect(told).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    expect(t.moved()).toBeLessThan(0.05);
    await seconds(6);
    t.stop();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(t.lava.burned).toBe(0);
  }, 20_000);

  it("does not go into water, over a drop, into fire or other lava, and says once that there is no way", async () => {
    const trap: Terrain = (x, y, z) => {
      if (x === 0 && z === 0) return y < 64 ? "stone" : "air";
      if (x === 1 && z === 0) return y < 64 ? "stone" : "air";
      if (x >= 2) return y < 66 ? "stone" : "air";
      if (x === 0 && z === 1) return y === 63 ? "water" : y < 63 ? "stone" : "air";
      if (x === 0 && z === -1) return y === 64 ? "fire" : y < 64 ? "netherrack" : "air";
      if (x === -1 && z === 0) return y < 58 ? "stone" : "air";
      return y < 67 ? "stone" : "air";
    };
    const t = await stand(trap, START);
    t.lava.put(1, 65, 0, "lava");
    await seconds(1.5);
    t.stop();
    expect(t.escapes.map((e) => e.result)).toEqual(["no safe way"]);
    expect(t.moved()).toBeLessThan(0.05);
  }, 20_000);

  it("only leaning over a shaft that lava falls down, it moves back to the middle of its cell", async () => {
    const shaft: Terrain = (x, y, z) => {
      if (z !== 0 || x < 0 || x > 1) return y < 72 ? "stone" : "air";
      if (x === 0) return y < 64 || y > 65 ? "stone" : "air";
      return y < 55 ? "stone" : "air";
    };
    const t = await stand(shaft, [0.9, 64, 0.5]);
    t.lava.put(1, 67, 0, "lava");
    await seconds(7);
    t.stop();
    expect(t.lava.burned).toBe(0);
    expect(t.escapes.map((e) => e.result)).toEqual(["safe"]);
    expect(t.bot.entity.position.x).toBeLessThan(0.7);
  }, 20_000);

  it("does not cut a corner that lava is about to reach", async () => {
    // The step at 1 65 1 is nearest, past the corner at 1 64 0. The other way out is the passage towards -x.
    const terrain: Terrain = (x, y, z) => {
      if (x === 1 && z === 1) return y < 65 ? "stone" : "air";
      return y < (z === 0 && x > -7 && x < 7 ? 64 : 72) ? "stone" : "air";
    };
    const t = await stand(terrain, START, { nether: true });
    const window = { id: 1 };
    const closeWindow = () => {
      Object.assign(t.bot, { currentWindow: null });
      (t.bot.emit as (event: string, what: unknown) => void)("windowClose", window);
    };
    Object.assign(t.bot, { currentWindow: window, closeWindow });
    t.lava.put(5, 64, 0, "lava");
    await seconds(6);
    t.stop();
    expect(t.lava.burned).toBe(0);
    expect(t.bot.entity.position.x).toBeLessThan(-1);
  }, 20_000);

  it.each(["oak_fence", "glass_pane"])(
    "does not push against a %s that stands in the middle of its cell",
    async (block) => {
      const t = await stand(
        field((x, y, z) => (x === 0 && y === 64 && z === 0 ? block : undefined)),
        [0.5, 64, 0.94],
      );
      t.lava.put(0, 64, 3, "lava");
      t.lava.put(3, 64, 1, "lava");
      await seconds(7);
      t.stop();
      expect(t.lava.burned).toBe(0);
    },
    20_000,
  );

  it("nor against a mob that stands there", async () => {
    const shaft: Terrain = (x, y, z) => {
      if (z !== 0 || x < -1 || x > 1) return y < 72 ? "stone" : "air";
      return y < (x === 1 ? 55 : 64) || (y > 65 && x < 1) ? "stone" : "air";
    };
    const t = await stand(shaft, [0.9, 64, 0.5]);
    const position = t.bot.entity.position.clone();
    position.x = 0.2;
    Object.assign(t.bot.entities, { 99: { id: 99, position, width: 0.6, height: 1.8 } });
    t.lava.put(1, 67, 0, "lava");
    await seconds(1);
    t.stop();
    // The way leads on to the next cell, as it did before.
    expect(t.moved()).toBeGreaterThan(0.6);
  }, 20_000);

  it("cuts such a corner after all when there is no other way out", async () => {
    const terrain: Terrain = (x, y, z) => {
      if (x === 1 && z === 1) return y < 65 ? "stone" : "air";
      return y < (z === 0 && x >= 0 && x < 7 ? 64 : 72) ? "stone" : "air";
    };
    const t = await stand(terrain, START, { nether: true });
    t.lava.put(3, 64, 0, "lava");
    await seconds(5);
    t.stop();
    // The lava can brush it at the corner.
    expect(t.lava.burned).toBeLessThan(10);
    expect(t.bot.entity.position.y).toBe(65);
  }, 20_000);

  it("leaves with less than the usual margin when it would burn otherwise", async () => {
    const terrain: Terrain = (x, y, z) => {
      if (y < 64 || x !== 0 || z < -2 || z > 1) return y < 72 ? "stone" : "air";
      return y > 64 || z >= 0 ? "air" : z === -1 ? "repeater" : "chest";
    };
    const t = await stand(terrain, [0.5, 64, 0.88], { nether: true });
    t.lava.put(0, 64, 1, "lava");
    await seconds(5);
    t.stop();
    expect(t.lava.health).toBeGreaterThan(0);
    expect(t.bot.entity.position.z).toBeLessThan(-1);
  }, 20_000);

  it.each([0, 1, 2, 3, 4, 5])(
    "steps back on its ledge, and not down under the lava, poured %i ticks later",
    async (ticks) => {
      const terrain: Terrain = (x, y, z) => {
        if (x === 1 && z === 0) return y < 64 ? "stone" : "air";
        const ledge = (x === 0 && z === 0) || (x === 1 && z === 1);
        return ledge && (y === 65 || y === 66) ? "air" : "stone";
      };
      const t = await stand(terrain, [0.9, 65, 0.5], { nether: true });
      await seconds(0.5 + ticks * 0.05);
      t.lava.put(1, 68, 0, "lava");
      await seconds(5);
      t.stop();
      expect(t.lava.burned).toBe(0);
    },
    20_000,
  );

  it.each([
    "oak_trapdoor[facing=east,half=bottom,open=true]",
    "oak_trapdoor[facing=west,half=bottom,open=true]",
    "ladder[facing=east]",
    "ladder[facing=north]",
  ])(
    "does not step into a shaft with %s from its edge",
    async (block) => {
      const shaft = field((x, y, z) => {
        if (x !== 0 || z !== 0 || y > 63 || y < 50) return undefined;
        return y === 63 || block.startsWith("ladder") ? block : "air";
      });
      const t = await stand(shaft, [0.12, 64, 0.5]);
      t.lava.put(-4, 64, 0, "lava");
      await seconds(7);
      t.stop();
      expect(t.lava.burned).toBe(0);
      expect(t.world.stats.lowest).toBeGreaterThan(62.5);
    },
    20_000,
  );

  it.each([0, 2, 4])(
    "gets away from the fence post it is pressed against when nothing else is left, poured %i ticks later",
    async (ticks) => {
      const terrain: Terrain = (x, y, z) => {
        if (x === 0 && y === 64 && z === 0) return "oak_fence";
        if (x === 0 && z > -4 && z < 7) return y < 64 ? "stone" : "air";
        // The only way out.
        if (x === 1 && z === 1) return y < 65 ? "stone" : "air";
        return y < 72 ? "stone" : "air";
      };
      const t = await stand(terrain, [0.5, 64, 0.94], { nether: true });
      await seconds(0.5 + ticks * 0.05);
      t.lava.put(0, 64, 3, "lava");
      await seconds(7);
      t.stop();
      expect(t.lava.health).toBeGreaterThan(0);
      expect(t.bot.entity.position.x).toBeGreaterThan(1);
      expect(t.bot.entity.position.y).toBeCloseTo(65, 1);
    },
    20_000,
  );

  it("looks for the way again when it is pushed off it", async () => {
    // Lava lies in the ground between the way it takes and where the push leaves it.
    const t = await stand(
      field((x, y, z) => (y === 63 && z === 1 && x < 0 ? "lava" : undefined)),
      START,
    );
    onLavaEscape(t.bot, () => setTimeout(() => t.world.teleport(-1.5, 64, 2.6), 150));
    t.lava.put(2, 64, 0, "lava");
    await seconds(5);
    t.stop();
    expect(t.lava.burned).toBe(0);
    expect(t.bot.entity.position.z).toBeGreaterThan(2);
  }, 20_000);

  it("nobody waits for it longer than the limit", async () => {
    const t = await stand(
      field(() => undefined),
      START,
    );
    // It waits for the window first, for more than a second.
    Object.assign(t.bot, { currentWindow: { id: 1 }, closeWindow: () => undefined });
    const begun = new Promise<void>((resolve) => onLavaEscape(t.bot, resolve));
    t.lava.put(2, 64, 0, "lava");
    await begun;
    const since = Date.now();
    expect(await waitUntilClearOfLava(t.bot, undefined, 100)).toBeUndefined();
    expect(Date.now() - since).toBeLessThan(800);
    t.stop();
  }, 20_000);

  const house =
    (door: string): Terrain =>
    (x, y, z) => {
      if (y < 64 || y > 66) return y > 67 ? "air" : "stone";
      if (Math.abs(x) > 3 || Math.abs(z) > 1)
        return Math.abs(z) > 2 || x > 4 ? "stone" : x < -4 ? "air" : "stone";
      if (x === -3)
        return z !== 0 || y === 66
          ? "stone"
          : `${door}[facing=west,half=${y === 64 ? "lower" : "upper"},open=false]`;
      return "air";
    };
  const street =
    (door: string): Terrain =>
    (x, y, z) =>
      x < -3 ? (y < 64 ? "stone" : "air") : house(door)(x, y, z);
  it.each([
    ["its own", true],
    ["a stranger's", false],
  ])(
    "%s door is used or left alone",
    async (_name, mine) => {
      const t = await stand(street("oak_door"), [-1.5, 64, 0.5]);
      setHomeRecords(t.bot.username, () => ({
        buildings: [{ min: { x: -3, y: 63, z: -2 }, max: { x: 4, y: 67, z: 2 }, mine }],
        things: [],
      }));
      t.lava.put(0, 64, 0, "lava");
      await seconds(9);
      t.stop();
      expect(t.world.stats.clicked.length > 0).toBe(mine);
      expect(t.bot.entity.position.x < -3).toBe(mine);
      if (mine) expect(t.lava.burned).toBe(0);
    },
    20_000,
  );
});

it("lava over water, which turns to stone, is thought through to an end", async () => {
  const t = await stand(
    field((x, y) => (x === 2 && y === 63 ? "water" : undefined)),
    START,
  );
  t.lava.put(2, 65, 0, "lava");
  await seconds(4);
  t.stop();
  expect(t.lava.burned).toBe(0);
}, 20_000);

describe.concurrent("only for immediate danger", () => {
  it.each<[string, Terrain]>([
    ["at the shore of a lava lake", field((x, y) => (x >= 1 && y === 63 ? "lava" : undefined))],
    [
      "below a held-back lake",
      field((x, y) => (x === 1 && y < 67 ? "glass" : x > 1 && y < 66 ? "lava" : undefined)),
    ],
    [
      "beside lava that has run out",
      field((x, y, z) => {
        const far = Math.abs(x - 4) + Math.abs(z);
        return y === 64 && far < 4 ? `lava[level=${far * 2}]` : undefined;
      }),
    ],
  ])(
    "%s it stays, also when blocks beside the lava change",
    async (_name, terrain) => {
      const t = await stand(terrain, START);
      for (let i = 0; i < 6; i += 1) {
        t.lava.put(1, 68, 1, i % 2 ? "air" : "stone");
        t.lava.put(2, 65, 2, i % 2 ? "air" : "stone");
        await seconds(0.6);
      }
      t.stop();
      expect(t.escapes).toEqual([]);
      expect(t.moved()).toBeLessThan(0.05);
    },
    20_000,
  );

  it("lava that flows down a hole beside it does not chase it away", async () => {
    const t = await stand(
      field((x, y, z) => (x === 3 && z === 0 && y > 55 && y < 64 ? "air" : undefined)),
      START,
    );
    t.lava.put(2, 64, 0, "lava");
    await seconds(5);
    t.stop();
    expect(t.lava.burned).toBe(0);
    expect(t.escapes).toEqual([]);
  }, 20_000);
});

it.each([
  ["fire", "Fire reached 0 64 0; the body walked to"],
  ["lava", "Lava reached 0 64 0; the body walked to"],
])(
  "a body that %s has reached steps out of it",
  async (kind, text) => {
    const t = await stand(
      field(() => undefined),
      START,
    );
    if (kind === "fire") t.world.set(0, 64, 0, "fire");
    else t.lava.put(0, 64, 0, "lava[level=6]");
    await seconds(3);
    t.stop();
    expect(t.escapes).toHaveLength(1);
    expect(describeLavaEscape(t.escapes[0]!)).toContain(text);
    expect(t.escapes[0]).toMatchObject({ result: "safe", touched: true });
  },
  20_000,
);

it("the movement log names who let a key go, not the reflex that passed it on", async () => {
  const log = vi.mocked(console.log);
  const { bot, close } = landWorld(
    corridor((x) => (x === 1 ? "stone" : undefined)),
    START,
  );
  installModernMovement(bot);
  logMovement(bot, () => undefined);
  installLavaReflex(bot);
  bot.setControlState("jump", true);
  bot.setControlState("jump", false);
  bot.setControlState("forward", true);
  bot.setControlState("forward", false);
  bot.setControlState("right", true);
  bot.setControlState("left", true);
  await seconds(3);
  close();
  const line = log.mock.calls
    .map(([said]) => String(said))
    .find((said) => said.includes("released="));
  expect(line).toContain("released=forward by lava-reflex.test ");
}, 20_000);
