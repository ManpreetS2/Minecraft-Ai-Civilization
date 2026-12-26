/** What a body does by itself after a blow, with the installed physics and 1.21.11 blocks. */
import type { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installHitReflex } from "./hit-reflex.js";
import { moveToPosition } from "./pathing.js";
import { field, landWorld, type LandWorld, type Terrain } from "./testing/land-world.js";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const KEYS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const;
const held = ({ bot }: LandWorld) => KEYS.filter((key) => bot.getControlState(key));

/** Every key pressed and every turn of the head from now on. Not a spy: a test that starts meanwhile would clear it. */
function watchHands({ bot }: LandWorld): string[] {
  const done: string[] = [];
  const { setControlState, look } = bot;
  bot.setControlState = (key, on) => {
    done.push(key);
    setControlState.call(bot, key, on);
  };
  bot.look = async (...args) => {
    done.push("look");
    await look.apply(bot, args);
  };
  return done;
}

/** A zombie's hit, as the server sends it. `towards` in quarter turns: 0 is +x, 1 is +z. */
function hit({ bot }: LandWorld, towards: number) {
  const angle = (towards * Math.PI) / 2;
  const velocity = {
    x: Math.cos(angle) * 0.4,
    y: bot.entity.onGround ? 0.36 : -0.08,
    z: Math.sin(angle) * 0.4,
  };
  bot.entity.velocity.set(velocity.x, velocity.y, velocity.z);
  const client = (bot as unknown as { _client: EventEmitter })._client;
  client.emit("entity_velocity", { entityId: bot.entity.id, velocity });
}

/** Ground for z from -1 to 1, and `beside` it on both sides. */
const lane =
  (beside: Terrain): Terrain =>
  (x, y, z) =>
    y > 63 ? "air" : Math.abs(z) <= 1 ? "stone" : beside(x, y, z);
const LAVA = lane((_x, y) => (y > 60 ? "lava" : "stone"));
const DROP = lane((_x, y) => (y < 40 ? "stone" : "air"));

describe.concurrent("a body that stands and is hit", () => {
  it.each<[string, Terrain, number, number]>([
    ["lava", LAVA, 1.5, 1],
    ["lava", LAVA, 0.5, 1],
    ["lava", LAVA, -0.5, 3.1],
    ["a drop", DROP, 1.5, 1],
    ["a drop", DROP, 1.5, 0.8],
    ["a drop", DROP, 0.5, 1],
    ["a drop", DROP, 1.8, 1],
    ["lava", LAVA, 1.8, 1],
  ])(
    "does not end up in %s (%#)",
    async (_what, terrain, z, towards) => {
      const world = landWorld(terrain, [8.5, 64, z]);
      installHitReflex(world.bot);
      await sleep(200);
      hit(world, towards);
      await sleep(2_500);
      const { y } = world.bot.entity.position;
      const keys = held(world);
      world.close();
      expect([...world.stats.touched]).toEqual([]);
      expect(y).toBe(64);
      expect(keys).toEqual([]);
    },
    20_000,
  );

  /** The keys count towards a real player only while no window is open. */
  it.each(["a chest is open", "an item is on the cursor", "the crafting grid is in use"])(
    "presses nothing while %s, and steers once that is over",
    async (what) => {
      const world = landWorld(DROP, [8.5, 64, 1.5]);
      const bot = world.bot as unknown as {
        currentWindow: unknown;
        inventory: { selectedItem: unknown; slots: unknown[] };
      };
      let closed = 0;
      Object.assign(world.bot, { closeWindow: () => void (closed += 1) });
      const busy = (on: boolean) => {
        const thing = on ? { name: "oak_planks" } : null;
        if (what.includes("chest")) bot.currentWindow = thing;
        else if (what.includes("cursor")) bot.inventory.selectedItem = thing;
        else bot.inventory.slots[1] = thing;
      };
      installHitReflex(world.bot);
      const hands = watchHands(world);
      await sleep(200);
      busy(true);
      hit(world, 1);
      await sleep(120);
      expect(hands).toEqual([]);
      busy(false);
      await sleep(2_000);
      const keys = held(world);
      world.close();
      expect(hands).toContain("forward");
      expect(closed).toBe(0);
      expect(keys).toEqual([]);
    },
    20_000,
  );

  it("lets go of the keys when a window opens while it steers", async () => {
    const world = landWorld(DROP, [8.5, 64, 1.5]);
    installHitReflex(world.bot);
    await sleep(200);
    hit(world, 1);
    await sleep(120);
    const before = held(world);
    (world.bot as { currentWindow: unknown }).currentWindow = { id: 1 };
    await sleep(120);
    const during = held(world);
    world.close();
    expect(before).toContain("forward");
    expect(during).toEqual([]);
  }, 20_000);

  it("touches no key when the push leads nowhere bad", async () => {
    const world = landWorld(
      field(() => undefined),
      [8.5, 64, 0.5],
    );
    installHitReflex(world.bot);
    const hands = watchHands(world);
    await sleep(200);
    hit(world, 1);
    await sleep(1_500);
    const { z } = world.bot.entity.position;
    world.close();
    expect(z).toBeGreaterThan(1.5);
    expect(hands).toEqual([]);
  }, 20_000);
});

describe.concurrent("a body on a ladder that is hit", () => {
  const cliff = field((x, y, z) => {
    if (x === 4 && z === 0 && y >= 64 && y <= 75) return "ladder[facing=west]";
    return x >= 5 && y < 76 ? "stone" : undefined;
  });
  it.each([1, 1.6, 2, 2.4, 3])(
    "gets back to it and climbs on down, hit towards %f",
    async (towards) => {
      const world = landWorld(cliff, [8.5, 76, 0.5]);
      const { bot } = world;
      installHitReflex(bot);
      await sleep(150);
      let hits = 0;
      let peak = 76;
      let fell = 0;
      bot.on("physicsTick", () => {
        const { x, y, z } = bot.entity.position;
        const rung = Math.floor(x) === 4 && Math.floor(z) === 0;
        if (rung || bot.entity.onGround) {
          fell = Math.max(fell, peak - y);
          peak = y;
        }
        if (hits > 0 || !rung || y > 73) return;
        hits += 1;
        hit(world, towards);
      });
      const result = await moveToPosition(
        bot,
        { x: 0, y: 64, z: 0 },
        { range: 1, timeoutMs: 20_000 },
      );
      world.close();
      expect(hits).toBe(1);
      expect(fell).toBeLessThan(3);
      expect(result).toMatchObject({ success: true });
    },
    40_000,
  );

  /** A ladder down to `bottom`, over grass, with something else in some cells. */
  const over = (bottom: number, cells: Record<string, string>) =>
    field((x, y, z) => {
      if (x === 4 && z === 0 && y >= bottom && y <= 75) return "ladder[facing=west]";
      return x >= 5 && y < 76 ? "stone" : cells[`${x} ${y} ${z}`];
    });
  it.each<[string, number, Record<string, string>]>([
    ["lava at its foot", 65, { "4 64 0": "lava" }],
    ["lava far below it", 68, { "4 63 0": "lava" }],
    ["fire beside its foot", 64, { "4 64 1": "fire" }],
    ["a cactus on the way back", 64, { "3 66 0": "cactus" }],
  ])(
    "does not go back to it over %s",
    async (_what, bottom, cells) => {
      const world = landWorld(over(bottom, cells), [4.4, 71, 0.5]);
      installHitReflex(world.bot);
      const hands = watchHands(world);
      world.bot.entity.onGround = false;
      await sleep(50);
      // Away from the wall, and off to the side.
      hit(world, 2.6);
      await sleep(2_500);
      world.close();
      expect(hands).toEqual([]);
      if (!cells["3 66 0"]) expect([...world.stats.touched]).toEqual([]);
    },
    20_000,
  );
});
