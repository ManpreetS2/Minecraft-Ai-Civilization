/**
 * Offline test helper, NOT used by production code and never connected to Minecraft: a body moved by the physics
 * package and pathfinder that Mineflayer itself uses, in a made-up world, with the server's rules for air and drowning.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const { Physics, PlayerState } = require("prismarine-physics");
const VERSION = "1.21.11";
const registry = require("prismarine-registry")(VERSION);
const Block = require("prismarine-block")(registry);

const TICK_MS = 50;
const MAX_AIR = 300;
const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];
/** A water source fills eight ninths of its block. */
const WATER_TOP = 8 / 9;
const HOLDS_WATER = new Set([
  "water",
  "bubble_column",
  "kelp",
  "kelp_plant",
  "seagrass",
  "tall_seagrass",
]);

/** A block's name, or "water 3" for water of that level: 1 to 7 flows, 8 falls. */
export type BlockNameAt = (x: number, y: number, z: number) => string;

/** Moves with the clock: use fake timers to run faster than real time. */
export function realPhysicsBody(nameAt: BlockNameAt, start: { x: number; y: number; z: number }) {
  const cache = new Map<string, unknown>();
  const blockAt = (at: Vec3) => {
    const p = at.floored();
    const key = p.toString();
    if (!cache.has(key)) {
      const [name, level] = nameAt(p.x, p.y, p.z).split(" ") as [string, string?];
      const { defaultState } = registry.blocksByName[name];
      const block = Block.fromStateId(defaultState + Number(level ?? 0), 1);
      block.position = p;
      cache.set(key, block);
    }
    return cache.get(key) as { name: string };
  };
  const world = { getBlock: blockAt, raycast: () => null };
  const physics = Physics(registry, world);
  const control: Record<string, boolean> = Object.fromEntries(CONTROLS.map((key) => [key, false]));
  const stats = { ticks: 0, eyesUnder: 0, longestUnder: 0, drownings: 0, died: false };
  let under = 0;
  let air = MAX_AIR;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const bot = Object.assign(emitter, {
    username: "Atlas",
    version: VERSION,
    registry,
    world,
    blockAt,
    physics,
    health: 20,
    food: 20,
    oxygenLevel: undefined as number | undefined,
    entities: {} as Record<number, unknown>,
    players: {},
    entity: {
      id: 1,
      position: new Vec3(start.x, start.y, start.z),
      velocity: new Vec3(0, 0, 0),
      onGround: false,
      isInWater: false,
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
    supportFeature: (name: string) => registry.supportFeature(name) as boolean,
    getControlState: (key: string) => control[key],
    setControlState(key: string, on: boolean) {
      if (key === "jump" && on && !control.jump) bot.jumpQueued = true;
      control[key] = on;
    },
    clearControlStates() {
      for (const key of CONTROLS) bot.setControlState(key, false);
    },
    async look(yaw: number, pitch = 0) {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    async lookAt(target: Vec3) {
      const d = target.minus(bot.entity.position);
      await bot.look(Math.atan2(-d.x, -d.z));
    },
    waitForTicks: (ticks: number) =>
      new Promise<void>((resolve) => {
        let left = ticks;
        const tick = () => {
          if (--left > 0) return;
          bot.removeListener("physicsTick", tick);
          resolve();
        };
        bot.on("physicsTick", tick);
      }),
    loadPlugin(plugin: (target: unknown) => void) {
      if (loaded.has(plugin)) return;
      loaded.add(plugin);
      plugin(bot);
    },
  });
  const loaded = new Set<unknown>();

  const eyesUnderWater = () => {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (!HOLDS_WATER.has(blockAt(eye).name)) return false;
    const full = HOLDS_WATER.has(blockAt(eye.offset(0, 1, 0)).name);
    return full || eye.y - Math.floor(eye.y) < WATER_TOP;
  };
  const hurt = (damage: number) => {
    bot.health = Math.max(0, bot.health - damage);
    bot.emit("health");
    if (bot.health > 0 || stats.died) return;
    stats.died = true;
    bot.emit("death");
  };
  /** The server's rule: 15 s of air, then 2 damage a second, and air returns four times as fast. */
  const breathe = () => {
    const eyes = eyesUnderWater();
    under = eyes ? under + 1 : 0;
    if (eyes) stats.eyesUnder += 1;
    stats.longestUnder = Math.max(stats.longestUnder, under);
    const before = air;
    air = eyes ? air - 1 : Math.min(MAX_AIR, air + 4);
    if (air <= -20) {
      air = 0;
      stats.drownings += 1;
      hurt(2);
    }
    if (air === before) return;
    // As Mineflayer's entity code reads the server's air_supply.
    bot.oxygenLevel = Math.round(air / 15);
    bot.emit("breath");
  };
  const timer = setInterval(() => {
    if (stats.died) return;
    stats.ticks += 1;
    physics.simulatePlayer(new PlayerState(bot, control), world).apply(bot);
    bot.emit("physicsTick");
    breathe();
  }, TICK_MS);

  const setBlock = (x: number, y: number, z: number, name: string) => {
    const at = new Vec3(x, y, z);
    const old = blockAt(at);
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 1);
    block.position = at;
    cache.set(at.toString(), block);
    bot.emit(`blockUpdate:${at.toString()}`, old, block);
  };

  return {
    bot: bot as unknown as Bot,
    setBlock,
    /**
     * Gives the body items and Mineflayer's own placing code, answered as a server does: `delayMs` later, and refused
     * where the body is in the way. `answers` false: the packet is lost.
     */
    giveBlocks(items: Record<string, number>, delayMs = 100) {
      const server = { delayMs, answers: true, sent: 0, placed: [] as string[] };
      const held = () =>
        Object.entries(items)
          .filter(([, count]) => count > 0)
          .map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id }));
      const extra = {
        inventory: { slots: [], items: held },
        heldItem: null as { name: string } | null,
        async equip(item: { name: string }) {
          extended.heldItem = item;
        },
        swingArm: () => undefined,
        _nextSequence: () => (server.sent += 1),
        _client: {
          write(packet: string, data: { location: Vec3; direction: number }) {
            const name = extended.heldItem?.name;
            if (packet !== "block_place" || !name || !server.answers) return;
            const face = [
              [0, -1, 0],
              [0, 1, 0],
              [0, 0, -1],
              [0, 0, 1],
              [-1, 0, 0],
              [1, 0, 0],
            ][data.direction] as [number, number, number];
            const at = data.location.plus(new Vec3(...face));
            setTimeout(() => {
              const p = bot.entity.position;
              const inTheWay =
                Math.abs(p.x - at.x - 0.5) < 0.8 &&
                Math.abs(p.z - at.z - 0.5) < 0.8 &&
                p.y < at.y + 1 &&
                p.y + 1.8 > at.y;
              const free = ["water", "air"].includes(blockAt(at).name);
              const against = blockAt(data.location).name;
              setBlock(data.location.x, data.location.y, data.location.z, against);
              const done = free && !inTheWay && items[name]! > 0;
              if (done) {
                items[name]! -= 1;
                server.placed.push(`${name} ${at.x},${at.y},${at.z}`);
              }
              setBlock(at.x, at.y, at.z, done ? name : blockAt(at).name);
            }, server.delayMs);
          },
        },
      };
      const extended = Object.assign(bot, extra);
      require("./lib/plugins/generic_place.js")(bot);
      require("./lib/plugins/place_block.js")(bot);
      return server;
    },
    stats,
    hurt,
    /** A blow's knockback. */
    push(x: number, y: number, z: number) {
      bot.entity.velocity.translate(x, y, z);
    },
    setAir(ticks: number) {
      air = ticks;
      bot.oxygenLevel = Math.round(air / 15);
    },
    eyesUnderWater,
    stop: () => clearInterval(timer),
  };
}

/** The pond Atlas drowned in, from the four terrain maps of smoke test 7. x from -11, z from 1; "?" was not mapped. */
const POND: Record<number, string[]> = {
  63: ["gggg..", "gg....", "g.....", "g.....", "gl....", "ggl.l?", "ggggg?"],
  62: ["dddd~~", "ddg~~~", "dg~~~~", "dg~~~~", "dg~~~~", "ddggg?", "ddddd?"],
  61: ["ddddd~", "ddd~~~", "ddd~~~", "ddd~~~", "dddd~~", "ddddd?", "ddddd?"],
  60: ["ddddd~", "dddd~~", "dddc~~", "dddd~~", "ddddd~", "ddddd?", "ddddd?"],
};
const LEGEND: Record<string, string> = {
  g: "grass_block",
  d: "dirt",
  c: "clay",
  "~": "water",
  ".": "air",
  l: "leaf_litter",
};

/** Beyond the maps: open water to the east as far as x = -3, and grass at the level of the higher bank around it. */
export const smokeSevenPond: BlockNameAt = (x, y, z) => {
  const cell = POND[y]?.[z - 1]?.[x + 11];
  if (cell && cell !== "?") return LEGEND[cell]!;
  if (y < 60) return "stone";
  if (y > 63) return "air";
  if (x >= -5 && x <= -3 && z >= 1 && z <= 5) return y === 63 ? "air" : "water";
  return y === 63 ? "grass_block" : "dirt";
};
