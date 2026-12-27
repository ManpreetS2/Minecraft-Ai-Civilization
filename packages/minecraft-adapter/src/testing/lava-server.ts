/**
 * Offline test helper, NOT used by production code: the server's side of flowing lava and of what it does to a body, in
 * a `landWorld`. It keeps its own blocks and scheduled ticks, as 1.21.11 does, and does not ask the code under test.
 * UNVERIFIED against a live server: this follows the vanilla rules, it is not a recording of Paper.
 */
import { Vec3 } from "vec3";
import type { LandWorld } from "./land-world.js";

type Fluid = { amount: number; falling: boolean; source: boolean };
type Cell = [number, number, number];
const TICK_MS = 50;
const SIDES: Cell[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const COLOURS =
  "white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black";
const POTTED =
  "torchflower oak_sapling spruce_sapling birch_sapling jungle_sapling acacia_sapling cherry_sapling dark_oak_sapling pale_oak_sapling mangrove_propagule fern dandelion poppy blue_orchid allium azure_bluet red_tulip orange_tulip white_tulip pink_tulip oxeye_daisy cornflower lily_of_the_valley wither_rose red_mushroom brown_mushroom dead_bush cactus bamboo crimson_fungus warped_fungus crimson_roots warped_roots azalea_bush flowering_azalea_bush open_eyeblossom closed_eyeblossom";
const HEADS =
  "skeleton_skull skeleton_wall_skull wither_skeleton_skull wither_skeleton_wall_skull zombie_head zombie_wall_head player_head player_wall_head creeper_head creeper_wall_head dragon_head dragon_wall_head piglin_head piglin_wall_head";
/**
 * Blocks with a shape that are not "solid" to the game, so that lava flows into them. Written out by hand from the
 * property "(Legacy) Solid" of the MCPropertyEncyclopedia, which reads it from the game (`BlockStateBase#isSolid`).
 * Those that can hold water are not here: they take no lava.
 */
export const LETS_LAVA_IN = new Set([
  ...COLOURS.split(" ").map((colour) => `${colour}_carpet`),
  ...POTTED.split(" ").map((plant) => `potted_${plant}`),
  ...HEADS.split(" "),
  ..."moss_carpet pale_moss_carpet repeater comparator flower_pot lily_pad cocoa pitcher_crop".split(
    " ",
  ),
  ..."azalea flowering_azalea end_rod chorus_plant chorus_flower".split(" "),
]);

export type LavaServer = {
  /** Someone pours a source here, or a block that held lava back is gone ("air"). */
  put(x: number, y: number, z: number, spec: string): void;
  health: number;
  /** Ticks that the body spent in lava. */
  burned: number;
  stop(): void;
};

/** `slower`: how many times longer than 50 ms a tick of the server takes. */
export function lavaServer(
  world: LandWorld,
  options: { nether?: boolean; slower?: number } = {},
): LavaServer {
  const { bot } = world;
  const drop = options.nether ? 1 : 2;
  const delay = options.nether ? 10 : 30;
  const holeRange = options.nether ? 4 : 2;
  Object.assign(bot.game, { dimension: options.nether ? "the_nether" : "overworld" });
  const block = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z));
  const fluid = (x: number, y: number, z: number): Fluid | undefined => {
    const here = block(x, y, z);
    if (here?.name !== "lava") return undefined;
    const level = Number((here.getProperties() as { level?: number }).level ?? 0);
    if (level === 0) return { amount: 8, falling: false, source: true };
    return level >= 8
      ? { amount: 8, falling: true, source: false }
      : { amount: 8 - level, falling: false, source: false };
  };
  const holds = (x: number, y: number, z: number) => {
    const here = block(x, y, z);
    if (!here || /water|_door$|_sign$|ladder/.test(here.name)) return false;
    return here.name === "lava" || here.boundingBox === "empty" || LETS_LAVA_IN.has(here.name);
  };
  const isHole = (x: number, y: number, z: number) => holds(x, y - 1, z);
  let time = 0;
  const ticks = new Map<string, number>();
  const schedule = (x: number, y: number, z: number, after: number) => {
    const key = `${x},${y},${z}`;
    if (!ticks.has(key)) ticks.set(key, time + after);
  };
  const change = (x: number, y: number, z: number, spec: string) => {
    world.set(x, y, z, spec);
    for (const [dx, dy, dz] of [[0, 0, 0], [0, 1, 0], [0, -1, 0], ...SIDES] as Cell[])
      if (fluid(x + dx, y + dy, z + dz)) schedule(x + dx, y + dy, z + dz, delay);
  };
  /** What a cell that does not hold a source ought to hold. */
  const wanted = (x: number, y: number, z: number): Fluid | undefined => {
    if (fluid(x, y + 1, z)) return { amount: 8, falling: true, source: false };
    const most = Math.max(0, ...SIDES.map(([dx, , dz]) => fluid(x + dx, y, z + dz)?.amount ?? 0));
    return most > drop ? { amount: most - drop, falling: false, source: false } : undefined;
  };
  const write = (x: number, y: number, z: number, next: Fluid | undefined) => {
    const old = fluid(x, y, z);
    if (old && next && old.amount === next.amount && old.falling === next.falling) return;
    change(x, y, z, next ? `lava[level=${next.falling ? 8 : 8 - next.amount}]` : "air");
  };
  const slope = (x: number, y: number, z: number, steps: number, back: Cell): number => {
    let least = 1000;
    for (const [dx, , dz] of SIDES) {
      if (dx === -back[0] && dz === -back[2]) continue;
      const at: Cell = [x + dx, y, z + dz];
      if (!holds(...at) || fluid(...at)?.source) continue;
      if (isHole(...at)) return steps;
      if (steps < holeRange) least = Math.min(least, slope(...at, steps + 1, [dx, 0, dz]));
    }
    return least;
  };
  const act = (x: number, y: number, z: number) => {
    let now = fluid(x, y, z);
    if (!now) return;
    if (!now.source) {
      const next = wanted(x, y, z);
      write(x, y, z, next);
      if (!next) return;
      now = next;
    }
    const sides = SIDES.map((dir) => ({ dir, at: [x + dir[0], y, z + dir[2]] as Cell }));
    let spreads = now.source || !isHole(x, y, z);
    if (holds(x, y - 1, z) && !fluid(x, y - 1, z)) {
      write(x, y - 1, z, { amount: 8, falling: true, source: false });
      spreads = sides.filter(({ at }) => fluid(...at)?.source).length >= 3;
    }
    if (!spreads || (now.falling ? 7 : now.amount - drop) <= 0) return;
    const open = sides
      .filter(({ at }) => holds(...at) && !fluid(...at)?.source)
      .map(({ dir, at }) => ({ at, steps: isHole(...at) ? 0 : slope(...at, 1, dir) }));
    const least = Math.min(...open.map(({ steps }) => steps));
    for (const { at, steps } of open) if (steps === least) write(...at, wanted(...at));
  };

  const server: LavaServer = {
    put: change,
    health: 20,
    burned: 0,
    stop: () => clearInterval(timer),
  };
  Object.assign(bot, { health: 20 });
  let lastHit = -100;
  const timer = setInterval(
    () => {
      time += 1;
      for (const [key, at] of [...ticks]) {
        if (at > time) continue;
        ticks.delete(key);
        act(...(key.split(",").map(Number) as Cell));
      }
      const { x, y, z } = bot.entity.position;
      const inLava = [-0.299, 0.299].some((dx) =>
        [-0.299, 0.299].some((dz) =>
          [0, 1, 1.79].some(
            (dy) =>
              block(Math.floor(x + dx), Math.floor(y + dy), Math.floor(z + dz))?.name === "lava",
          ),
        ),
      );
      if (!inLava || server.health <= 0) return;
      server.burned += 1;
      if (time - lastHit < 10) return;
      lastHit = time;
      server.health = Math.max(0, server.health - 4);
      Object.assign(bot, { health: server.health });
      bot.emit("health");
      if (server.health === 0) bot.emit("death");
    },
    TICK_MS * (options.slower ?? 1),
  );
  return server;
}
