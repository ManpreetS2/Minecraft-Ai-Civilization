/**
 * #115: trips from high ground down to a target 4 or more blocks below, run on the real pathfinder and
 * Mineflayer's own movement physics. The terrain is made up; the smoke test's was never recorded.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { moveToPosition } from "./pathing.js";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const { Physics, PlayerState } = require("prismarine-physics");
const VERSION = "1.21.4";
const registry = require("prismarine-registry")(VERSION);
const Block = require("prismarine-block")(registry);

const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

/** A body on open ground whose surface is at y = height(x, z). */
function body(height: (x: number, z: number) => number, x: number, z: number) {
  const cache = new Map<string, unknown>();
  const blockAt = (at: Vec3) => {
    const p = at.floored();
    const key = p.toString();
    if (!cache.has(key)) {
      const name = p.y < height(p.x, p.z) ? "grass_block" : "air";
      const block = Block.fromStateId(registry.blocksByName[name].defaultState, 1);
      block.position = p;
      cache.set(key, block);
    }
    return cache.get(key);
  };
  const world = { getBlock: blockAt, raycast: () => null };
  const physics = Physics(registry, world);
  const control: Record<string, boolean> = Object.fromEntries(CONTROLS.map((key) => [key, false]));
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let loaded = false;
  const stats = { sprinted: false, overDrop: 0, lowest: Infinity };
  const bot = Object.assign(emitter, {
    username: `walker-${x}-${z}`,
    version: VERSION,
    registry,
    world,
    blockAt,
    physics,
    entities: {},
    players: {},
    entity: {
      position: new Vec3(x, height(Math.floor(x), Math.floor(z)), z),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      yaw: 0,
      pitch: 0,
      height: 1.8,
      eyeHeight: 1.62,
      effects: {},
      attributes: {},
    },
    inventory: { slots: [], items: () => [] },
    game: { minY: -64, height: 384 },
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    controlState: control,
    supportFeature: (name: string) => registry.supportFeature(name),
    getControlState: (key: string) => control[key],
    setControlState: (key: string, on: boolean) => {
      control[key] = on;
    },
    clearControlStates: () => {
      for (const key of CONTROLS) control[key] = false;
    },
    async look(yaw: number) {
      bot.entity.yaw = yaw;
    },
    async lookAt(target: Vec3) {
      const d = target.minus(bot.entity.position);
      bot.entity.yaw = Math.atan2(-d.x, -d.z);
    },
    waitForTicks: (ticks: number) => new Promise((resolve) => setTimeout(resolve, ticks * 50)),
    loadPlugin(plugin: (target: unknown) => void) {
      if (!loaded) plugin(bot);
      loaded = true;
    },
  });
  const timer = setInterval(() => {
    physics.simulatePlayer(new PlayerState(bot, control), world).apply(bot);
    stats.sprinted ||= control.sprint!;
    if (cellIsUnsafeToEnter(bot as unknown as Bot, bot.entity.position)) stats.overDrop += 1;
    stats.lowest = Math.min(stats.lowest, bot.entity.position.y);
    bot.emit("physicsTick");
  }, 50);
  cleanups.push(() => clearInterval(timer));
  return { bot: bot as unknown as Bot, stats };
}

/** Surface heights above y=70 in base 36, x to the right from -3, z down from -18. */
const HILLS = `
999a9998
89999998
89999988
88888888
88888888
77777777
77777777
87777788
88888888
99999999
aaaaaaaa
bbbbbbaa
cbbbbbba
cbbbbbba
bbbbbbba
bbccbbbb
bccccbbb
bcccccbb
bcccccbb
bcccccbb
bcccccba
bccdccba
`
  .trim()
  .split("\n");
const hills = (x: number, z: number) => {
  const row = HILLS[Math.max(0, Math.min(HILLS.length - 1, z + 18))]!;
  return 70 + parseInt(row[Math.max(0, Math.min(row.length - 1, x + 3))]!, 36);
};

describe("a trip down from high ground", () => {
  it("is never over a drop, where the hazard check would stop it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { bot, stats } = body(hills, 0.5, 0.5);
    const result = await moveToPosition(bot, { x: 1, y: 78, z: -15 }, { timeoutMs: 20_000 });
    expect(result).toMatchObject({ success: true });
    expect(stats.overDrop).toBe(0);
  }, 25_000);

  it("still sprints on level ground, also after a trip down", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { bot, stats } = body((x) => (x < 1 ? 74 : x > 4 ? 70 : 74 - x), 0.5, 0.5);
    expect(await moveToPosition(bot, { x: 8, y: 70, z: 0 })).toMatchObject({ success: true });
    expect(stats.sprinted).toBe(false);
    expect(await moveToPosition(bot, { x: 20, y: 70, z: 0 })).toMatchObject({ success: true });
    expect(stats.sprinted).toBe(true);
  }, 25_000);

  it("still refuses a 5-block drop with no way round, and stays on the ledge", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { bot, stats } = body((x) => (x <= 0 ? 84 : 79), -1.5, 0.5);
    const result = await moveToPosition(bot, { x: 10, y: 79, z: 0 }, { timeoutMs: 20_000 });
    expect(result).toMatchObject({ success: false, code: "HAZARD_BLOCKED", retryable: false });
    expect(stats.lowest).toBe(84);
  }, 25_000);
});
