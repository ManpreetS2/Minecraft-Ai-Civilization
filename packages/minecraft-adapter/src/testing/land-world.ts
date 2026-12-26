/**
 * A small offline world for tests of walking on land. Everything that decides how the body moves is the
 * installed code: Mineflayer's own physics plugin, prismarine-physics and mineflayer-pathfinder, with
 * 1.21.11 block data. Only the server side is made up: which blocks exist, which are loaded, and
 * when the server moves or pushes the body.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const VERSION = "1.21.11";
const registry = require("prismarine-registry")(VERSION);
const Block = require("prismarine-block")(registry);
const injectPhysics = require("./lib/plugins/physics.js");

/** "stone" or "oak_door[facing=east,half=lower,open=false]"; undefined is a chunk that is not loaded. */
export type BlockSpec = string | undefined;
export type Terrain = (x: number, y: number, z: number) => BlockSpec;

type AnyBlock = {
  name: string;
  position: Vec3;
  shapes: number[][];
  getProperties(): Record<string, unknown>;
};

function parse(spec: string): { name: string; properties: Record<string, string | boolean> } {
  const [name, rest] = spec.split("[");
  const properties: Record<string, string | boolean> = {};
  for (const pair of rest?.slice(0, -1).split(",") ?? []) {
    const [key, value] = pair.split("=") as [string, string];
    properties[key] = value === "true" ? true : value === "false" ? false : value;
  }
  return { name: name!, properties };
}

function makeBlock(spec: string): AnyBlock {
  const { name, properties } = parse(spec);
  const type = registry.blocksByName[name];
  if (!type) throw new Error(`no such block in ${VERSION}: ${name}`);
  const base = Block.fromStateId(type.defaultState, 1);
  if (Object.keys(properties).length === 0) return base;
  return Block.fromProperties(type.id, { ...base.getProperties(), ...properties }, 1);
}

const HURTS = new Set([
  "cactus",
  "sweet_berry_bush",
  "wither_rose",
  "fire",
  "soul_fire",
  "lava",
  "powder_snow",
]);
const HURTS_BELOW = new Set(["magma_block", "campfire", "soul_campfire"]);

export type LandWorld = {
  bot: Bot;
  /** What happened to the body so far. */
  stats: { lowest: number; longestFall: number; touched: Set<string>; clicked: string[] };
  /** Change a block, and tell the body about it as the server does. */
  set(x: number, y: number, z: number, spec: BlockSpec): void;
  /** Read the terrain again, as when chunks arrive. */
  reload(): void;
  /** The server puts the body somewhere else. */
  teleport(x: number, y: number, z: number): void;
  /** Knockback, in blocks per tick. */
  push(x: number, y: number, z: number): void;
  close(): void;
  /** The server ignores every click on a door or gate. */
  doorsStuck: boolean;
};

const CLICK_ANSWER_MS = 200;

let bodies = 0;

/** What bodies in the same world have in common. */
type Shared = {
  cells: Map<string, AnyBlock | null>;
  changed: Map<string, BlockSpec>;
  bodies: Array<EventEmitter & { username: string; entity: { id: number } }>;
};
const worlds = new WeakMap<LandWorld, Shared>();

/** `beside`: a world this body is in too. */
export function landWorld(
  terrain: Terrain,
  at: [number, number, number],
  beside?: LandWorld,
): LandWorld {
  const shared: Shared = (beside && worlds.get(beside)) ?? {
    cells: new Map(),
    changed: new Map(),
    bodies: [],
  };
  const { cells, changed } = shared;
  const blockAt = (point: Vec3) => {
    const p = point.floored();
    const key = `${p.x},${p.y},${p.z}`;
    let block = cells.get(key);
    if (block === undefined) {
      const spec = changed.has(key) ? changed.get(key) : terrain(p.x, p.y, p.z);
      block = spec === undefined ? null : makeBlock(spec);
      if (block) block.position = p;
      cells.set(key, block);
    }
    return block;
  };
  const client = Object.assign(new EventEmitter(), { state: "play", write: () => undefined });
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const plugins = new Set<unknown>();
  bodies += 1;
  const bot = Object.assign(emitter, {
    username: `walker-${bodies}`,
    version: VERSION,
    registry,
    world: { getBlock: blockAt, raycast: () => null },
    blockAt,
    _client: client,
    entities: {} as Record<string, unknown>,
    players: {} as Record<string, unknown>,
    isAlive: true,
    food: 20,
    entity: {
      id: bodies,
      type: "player",
      position: new Vec3(...at),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      eyeHeight: 1.62,
      effects: {},
      attributes: {},
    },
    inventory: { slots: [], items: () => [] },
    game: { minY: -64, height: 384, gameMode: "survival" },
    fireworkRocketDuration: 0,
    supportFeature: (name: string) => registry.supportFeature(name),
    async activateBlock(block: AnyBlock) {
      stats.clicked.push(block.name);
      const { open, half, facing } = block.getProperties();
      if (open === undefined || block.name.startsWith("iron_") || world.doorsStuck) return;
      const p = block.position;
      const flip = (q: Vec3) => {
        const old = blockAt(q);
        if (old?.name !== block.name) return;
        const props = { ...old.getProperties(), open: !open };
        const list = Object.entries(props).map(([key, value]) => `${key}=${String(value)}`);
        world.set(q.x, q.y, q.z, `${block.name}[${list.join(",")}]`);
      };
      // As in the game: the click is over once it is sent, and the server's answer comes later.
      setTimeout(() => {
        flip(p);
        if (half === "lower" && facing) flip(p.offset(0, 1, 0));
        if (half === "upper" && facing) flip(p.offset(0, -1, 0));
      }, CLICK_ANSWER_MS);
    },
    async dig(block: AnyBlock) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      world.set(block.position.x, block.position.y, block.position.z, "air");
    },
    loadPlugin(plugin: (target: unknown) => void) {
      if (!plugins.has(plugin)) plugin(bot);
      plugins.add(plugin);
    },
  });
  const stats: LandWorld["stats"] = {
    lowest: at[1],
    longestFall: 0,
    touched: new Set(),
    clicked: [],
  };
  injectPhysics(bot, {});
  let peak = at[1];
  bot.on("physicsTick", () => {
    const { position: p, onGround } = bot.entity;
    stats.lowest = Math.min(stats.lowest, p.y);
    peak = Math.max(peak, p.y);
    const climbing = /ladder|vine|water/.test(blockAt(p)?.name ?? "");
    if (climbing) peak = p.y;
    if (onGround) {
      stats.longestFall = Math.max(stats.longestFall, peak - p.y);
      peak = p.y;
    }
    for (const dx of [-0.299, 0.299]) {
      for (const dz of [-0.299, 0.299]) {
        for (const dy of [0, 1, 1.79]) {
          const name = blockAt(p.offset(dx, dy, dz))?.name;
          if (name && HURTS.has(name)) stats.touched.add(name);
        }
      }
    }
    const below = blockAt(p.offset(0, -0.1, 0))?.name;
    if (onGround && below && HURTS_BELOW.has(below)) stats.touched.add(below);
  });
  const world: LandWorld = {
    bot: bot as unknown as Bot,
    stats,
    doorsStuck: false,
    set(x, y, z, spec) {
      const p = new Vec3(x, y, z);
      const old = blockAt(p);
      const key = `${x},${y},${z}`;
      changed.set(key, spec);
      cells.delete(key);
      for (const body of shared.bodies) body.emit("blockUpdate", old, blockAt(p));
    },
    reload() {
      const missing = [...cells].filter(([, block]) => block === null).map(([key]) => key);
      cells.clear();
      const arrived = new Map<string, Vec3>();
      for (const key of missing) {
        const [x, y, z] = key.split(",").map(Number) as [number, number, number];
        const column = new Vec3(Math.floor(x / 16) * 16, 0, Math.floor(z / 16) * 16);
        if (!arrived.has(String(column)) && blockAt(new Vec3(x, y, z)))
          arrived.set(String(column), column);
      }
      for (const column of arrived.values()) bot.emit("chunkColumnLoad", column);
    },
    teleport(x, y, z) {
      client.emit("position", { x, y, z, yaw: 0, pitch: 0, flags: 0, teleportId: 1 });
      peak = y;
      stats.lowest = Math.min(stats.lowest, y);
    },
    push(x, y, z) {
      const v = (bot as unknown as Bot).entity.velocity;
      v.x += x;
      v.y += y;
      v.z += z;
    },
    close() {
      bot.emit("end");
    },
  };
  for (const other of shared.bodies as unknown as (typeof bot)[]) {
    for (const [me, them] of [
      [bot, other],
      [other, bot],
    ] as const) {
      me.players[them.username] = { entity: them.entity };
      me.entities[them.entity.id] = them.entity;
    }
  }
  shared.bodies.push(bot);
  worlds.set(world, shared);
  bot.emit("login");
  world.teleport(...at);
  return world;
}

/** Grass with its surface at y=64, changed by `cells`: return a block, or undefined for the usual one. */
export function field(cells: (x: number, y: number, z: number) => string | undefined): Terrain {
  return (x, y, z) => cells(x, y, z) ?? (y < 64 ? "grass_block" : "air");
}

/** One block wide between high stone walls, from x=-4 along z=0, so there is no way round anything. */
export function corridor(cells: (x: number, y: number) => string | undefined): Terrain {
  return (x, y, z) => {
    if (z !== 0 || x < -4) return y < 90 ? "stone" : "air";
    return cells(x, y) ?? (y < 64 ? "stone" : "air");
  };
}
