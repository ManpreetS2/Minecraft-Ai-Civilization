import type { Bot } from "mineflayer";
import {
  HOSTILE_MOB_NAMES,
  isEntityPresent,
  type BlockGroup,
  type Sighting,
  type Surroundings,
  type Vec3,
} from "@civ/shared";
import { Vec3 as Vec3Class } from "vec3";

/** How far a citizen looks, for blocks, creatures and citizens alike. */
export const SIGHT_RANGE = 32;
/** Rays in every direction, about 2 degrees apart: one block's width at the full range. */
const RAYS = 10_000;
/** Far above any real crowd: only the nearest are checked, so a mob farm cannot make one look run long. */
const MAX_CREATURES = 1_000;
/** Block reads one look may spend on finding open sky. */
const SKY_READS = 20_000;
const EYE_HEIGHT = 1.62;
const HIGHEST_Y = 320;

const DIRECTIONS = (() => {
  const all = new Float64Array(RAYS * 3);
  const turn = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < RAYS; i += 1) {
    const y = 1 - (2 * i + 1) / RAYS;
    const flat = Math.sqrt(1 - y * y);
    all.set([Math.cos(turn * i) * flat, y, Math.sin(turn * i) * flat], i * 3);
  }
  return all;
})();

type Kind = {
  name: string;
  /** Sight passes through. Anything not known to let it through stops it, including unloaded chunks. */
  through: boolean;
  group?: BlockGroup;
};
const UNKNOWN: Kind = { name: "", through: false };

/** No collision, but nothing can be seen behind them. */
const OPAQUE_WITHOUT_COLLISION =
  /^(lava|powder_snow|nether_portal|end_portal|end_gateway|moving_piston|bubble_column)$|_banner$/;
const SEE_THROUGH_SOLIDS =
  /^(?!tinted_)(.*glass|.*glass_pane|.*_carpet|.*_fence|.*_fence_gate|iron_bars|.*_bars|.*chain|ladder|.*lantern|lily_pad|flower_pot|potted_.*|end_rod|scaffolding)$/;

function letsSightThrough(name: string, boundingBox: string | undefined, variant: number): boolean {
  if (name === "sea_lantern" || name === "jack_o_lantern") return false;
  // One or two layers; a deeper drift can hide what lies behind it.
  if (name === "snow") return variant < 2;
  if (boundingBox === "empty") return !OPAQUE_WITHOUT_COLLISION.test(name);
  return SEE_THROUGH_SOLIDS.test(name);
}

/** First match wins. Ground such as grass, dirt and sand is left out. */
const GROUPS: ReadonlyArray<readonly [BlockGroup, RegExp]> = [
  ["trees", /^(?!stripped_)(.*_log|.*_leaves|crimson_stem|warped_stem)$/],
  ["water", /^water$/],
  ["lava and fire", /^(lava|fire|soul_fire|magma_block)$/],
  ["ores", /(_ore$|^ancient_debris$)/],
  [
    "stone",
    /^(stone|deepslate|granite|diorite|andesite|tuff|calcite|sandstone|red_sandstone|blackstone|basalt|netherrack|end_stone)$/,
  ],
  [
    "crops and food plants",
    /^(wheat|carrots|potatoes|beetroots|melon|pumpkin|sugar_cane|sweet_berry_bush|cocoa|nether_wart|red_mushroom|brown_mushroom|farmland)$/,
  ],
  ["containers", /(^|_)(chest|barrel|shulker_box)$/],
  ["beds", /_bed$/],
  [
    "workstations",
    /^(crafting_table|furnace|blast_furnace|smoker|anvil|chipped_anvil|damaged_anvil|smithing_table|stonecutter|grindstone|loom|cartography_table|fletching_table|brewing_stand|enchanting_table|composter|lectern)$/,
  ],
  [
    "light sources",
    /(torch$|lantern$|campfire$|candle$|^glowstone$|^shroomlight$|^redstone_lamp$|^end_rod$)/,
  ],
  [
    "building blocks",
    /(_planks|bricks|_stairs|_slab|_door|_trapdoor|_fence|_fence_gate|_wall|_sign|_banner|_wool|_concrete|_glazed_terracotta|glass|glass_pane|_bars)$|^(cobblestone|mossy_cobblestone|cobbled_deepslate|ladder|bookshelf|hay_block|dirt_path|scaffolding)$|^(stripped|polished|smooth|cut|chiseled)_|^(?!moss_|pale_moss_).*_carpet$/,
  ],
];

type StateInfo = { name: string; boundingBox?: string; minStateId?: number };

function classify(info: StateInfo | undefined, stateId: number): Kind {
  if (!info) return UNKNOWN;
  // An infested block looks exactly like the plain one, so the citizen is not told the difference.
  const name = info.name.replace(/^infested_/, "");
  return {
    name,
    through: letsSightThrough(name, info.boundingBox, stateId - (info.minStateId ?? stateId)),
    group: GROUPS.find(([, pattern]) => pattern.test(name))?.[0],
  };
}

type Column = { getBlockStateId(pos: Vec3Class): number };

/** The blocks around one eye position, each read from the loaded world at most once. */
class SightVolume {
  private readonly side = SIGHT_RANGE * 2 + 3;
  private readonly cells = new Uint16Array(this.side ** 3);
  private readonly kinds: Kind[] = [UNKNOWN];
  private readonly kindByState = new Map<number, number>();
  private readonly columns = new Map<string, Column | null>();
  private readonly corner: Vec3;
  private readonly at = new Vec3Class(0, 0, 0);

  constructor(
    private readonly bot: Bot,
    readonly eye: Vec3,
  ) {
    const reach = SIGHT_RANGE + 1;
    this.corner = {
      x: Math.floor(eye.x) - reach,
      y: Math.floor(eye.y) - reach,
      z: Math.floor(eye.z) - reach,
    };
  }

  /** Index into `kinds`; 0 is an unloaded chunk or an unknown block. */
  private read(x: number, y: number, z: number): number {
    const key = `${x >> 4},${z >> 4}`;
    let column = this.columns.get(key);
    if (column === undefined) {
      column = (this.bot.world.getColumn(x >> 4, z >> 4) as Column | undefined) ?? null;
      this.columns.set(key, column);
    }
    // The world itself answers "air" for a chunk that is not loaded.
    if (!column) return 0;
    const stateId = column.getBlockStateId(this.at.set(x & 15, y, z & 15));
    let kind = this.kindByState.get(stateId);
    if (kind === undefined) {
      const states = this.bot.registry.blocksByStateId as Record<number, StateInfo | undefined>;
      kind = this.kinds.push(classify(states[stateId], stateId)) - 1;
      this.kindByState.set(stateId, kind);
    }
    return kind;
  }

  kindAt(x: number, y: number, z: number): Kind {
    return this.kinds[this.read(x, y, z)]!;
  }

  /**
   * Visits every cell the ray enters, in order, and stops at the first that blocks sight. Moving one face at a time, it
   * cannot slip between two blocks that touch at an edge. True when nothing blocked it within `length`.
   */
  walk(
    dx: number,
    dy: number,
    dz: number,
    length: number,
    see?: (kind: Kind, x: number, y: number, z: number) => void,
    end?: Vec3,
  ): boolean {
    const { eye, corner, side } = this;
    let x = Math.floor(eye.x);
    let y = Math.floor(eye.y);
    let z = Math.floor(eye.z);
    const stepX = dx < 0 ? -1 : 1;
    const stepY = dy < 0 ? -1 : 1;
    const stepZ = dz < 0 ? -1 : 1;
    const perX = Math.abs(1 / dx);
    const perY = Math.abs(1 / dy);
    const perZ = Math.abs(1 / dz);
    let nextX = dx === 0 ? Infinity : (dx < 0 ? eye.x - x : x + 1 - eye.x) * perX;
    let nextY = dy === 0 ? Infinity : (dy < 0 ? eye.y - y : y + 1 - eye.y) * perY;
    let nextZ = dz === 0 ? Infinity : (dz < 0 ? eye.z - z : z + 1 - eye.z) * perZ;
    for (;;) {
      if (Math.min(nextX, nextY, nextZ) > length) return true;
      if (nextX <= nextY && nextX <= nextZ) {
        x += stepX;
        nextX += perX;
      } else if (nextY <= nextZ) {
        y += stepY;
        nextY += perY;
      } else {
        z += stepZ;
        nextZ += perZ;
      }
      const cell = ((y - corner.y) * side + (z - corner.z)) * side + (x - corner.x);
      // Stored one higher, so that 0 means "not read yet".
      let stored = this.cells[cell]!;
      if (stored === 0) {
        stored = this.read(x, y, z) + 1;
        this.cells[cell] = stored;
        const kind = this.kinds[stored - 1]!;
        if (kind.group) see?.(kind, x, y, z);
      }
      if (!this.kinds[stored - 1]!.through) return false;
      if (end) {
        end.x = x;
        end.y = y;
        end.z = z;
      }
    }
  }

  canSee(point: Vec3): boolean {
    const dx = point.x - this.eye.x;
    const dy = point.y - this.eye.y;
    const dz = point.z - this.eye.z;
    const length = Math.hypot(dx, dy, dz);
    if (length === 0) return true;
    return length <= SIGHT_RANGE && this.walk(dx / length, dy / length, dz / length, length);
  }
}

const COMPASS = [
  "north",
  "north-east",
  "east",
  "south-east",
  "south",
  "south-west",
  "west",
  "north-west",
];

/** Rough direction in words. North is negative z. */
export function directionTo(from: Vec3, to: Vec3): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const flat = Math.hypot(dx, dz);
  if (flat < 1) return dy >= 1.5 ? "above you" : dy < 0 ? "below you" : "right beside you";
  const compass = COMPASS[(Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) + 8) % 8]!;
  return dy >= 4 ? `${compass}, higher up` : dy <= -4 ? `${compass}, lower down` : compass;
}

type SeenEntity = Bot["entity"];

const INVISIBLE = 0x20;
const SPECTATOR = 3;

function isInvisible(entity: SeenEntity): boolean {
  const flags: unknown = entity.metadata?.[0];
  return typeof flags === "number" && (flags & INVISIBLE) !== 0;
}

const HOSTILE_CATEGORY = "Hostile mobs";
const CREATURE_TYPES = new Set(["animal", "ambient", "passive", "hostile", "mob"]);
const NOT_ANIMALS = /^(villager|wandering_trader|iron_golem|snow_golem|copper_golem|allay)$/;

type CreatureList = "hostiles" | "animals" | "otherCreatures";

function creatureList(bot: Bot, entity: SeenEntity): CreatureList | undefined {
  const name = entity.name;
  if (!name || !CREATURE_TYPES.has(entity.type)) return undefined;
  const category = (
    bot.registry.entitiesByName as Record<string, { category?: string } | undefined>
  )[name]?.category;
  if (name === "strider") return "animals";
  if (HOSTILE_MOB_NAMES.has(name) || entity.type === "hostile" || category === HOSTILE_CATEGORY)
    return "hostiles";
  return NOT_ANIMALS.test(name) ? "otherCreatures" : "animals";
}

type Biome = { temperature?: number; has_precipitation?: boolean | number };

function weatherIn(volume: SightVolume, bot: Bot, ends: Iterable<Vec3>): Surroundings["weather"] {
  const tried = new Set<string>();
  let reads = 0;
  for (const cell of ends) {
    const key = `${cell.x},${cell.z}`;
    if (tried.has(key)) continue;
    tried.add(key);
    let open = true;
    for (let y = cell.y; open && y < HIGHEST_Y; y += 1) {
      if ((reads += 1) > SKY_READS) return undefined;
      const kind = volume.kindAt(cell.x, y, cell.z);
      open = kind.through && kind.name !== "water";
    }
    if (!open) continue;
    if (!bot.isRaining) return "clear";
    // Looked up here because a block's own `biome` comes from a built-in list, not the one this server sent.
    const biome = (bot.registry.biomes as Record<number, Biome | undefined>)[
      bot.world.getBiome(new Vec3Class(cell.x, cell.y, cell.z))
    ];
    const falls = biome?.has_precipitation;
    if (falls === undefined || biome?.temperature === undefined) return "wet";
    // The server's own list sends this flag as 0 or 1.
    if (!Number(falls)) return "overcast";
    if (biome.temperature < 0.15) return "snow";
    return bot.thunderState > 0 ? "thunderstorm" : "rain";
  }
  return undefined;
}

/**
 * One look around from the body's eyes, in every direction, as a player can by turning its head. Blocks are found by
 * following sight outwards, so nothing behind, under or inside something opaque can appear. The work is bounded by the
 * number of rays and the range, whatever the world holds.
 */
export function lookAround(bot: Bot): Surroundings | undefined {
  const body = bot.entity;
  if (!body?.position) return undefined;
  const feet: Vec3 = { x: body.position.x, y: body.position.y, z: body.position.z };
  const eyeHeight = (body as { eyeHeight?: number }).eyeHeight ?? EYE_HEIGHT;
  const eye = { x: feet.x, y: feet.y + eyeHeight, z: feet.z };
  const volume = new SightVolume(bot, eye);
  const place = (name: string, at: Vec3): Sighting => ({
    name,
    distance: Math.hypot(at.x - feet.x, at.y - feet.y, at.z - feet.z),
    direction: directionTo(feet, at),
  });
  const byDistance = (a: Sighting, b: Sighting) => a.distance - b.distance;

  const dimension = bot.game?.dimension?.replace(/^minecraft:/, "");
  const result: Surroundings = {
    range: SIGHT_RANGE,
    timeOfDay: dimension === "overworld" ? (bot.time?.timeOfDay ?? undefined) : undefined,
    hostiles: [],
    animals: [],
    otherCreatures: [],
    citizens: [],
    blocks: [],
  };

  const eyeCell = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
  const inside = volume.kindAt(eyeCell.x, eyeCell.y, eyeCell.z);
  // With its head inside a block a citizen sees nothing; a door or trapdoor only fills part of its cell.
  if (!inside.through && !inside.name.endsWith("door")) return result;

  const nearest = new Map<string, { group: BlockGroup; at: Vec3; squared: number }>();
  const note = (kind: Kind, x: number, y: number, z: number) => {
    const at = { x: x + 0.5, y: y + 0.5, z: z + 0.5 };
    const squared = (at.x - feet.x) ** 2 + (at.y - feet.y) ** 2 + (at.z - feet.z) ** 2;
    const known = nearest.get(kind.name);
    if (!known || squared < known.squared)
      nearest.set(kind.name, { group: kind.group!, at, squared });
  };
  if (inside.group) note(inside, eyeCell.x, eyeCell.y, eyeCell.z);
  const ends: Vec3[] = [eyeCell];
  for (let i = 0; i < DIRECTIONS.length; i += 3) {
    const end = { ...eyeCell };
    volume.walk(DIRECTIONS[i]!, DIRECTIONS[i + 1]!, DIRECTIONS[i + 2]!, SIGHT_RANGE, note, end);
    ends.push(end);
  }
  result.blocks = [...nearest]
    .map(([name, { group, at }]) => ({ ...place(name, at), group }))
    .sort(byDistance);
  if (dimension === "overworld") result.weather = weatherIn(volume, bot, ends);

  const visible = (entity: SeenEntity) => {
    const { x, y, z } = entity.position;
    const height = entity.height || 1;
    return (
      !isInvisible(entity) &&
      [height * 0.9, height / 2, height * 0.1].some((up) => volume.canSee({ x, y: y + up, z }))
    );
  };
  for (const [username, player] of Object.entries(bot.players ?? {})) {
    const entity = player.entity;
    if (username === bot.username || !entity?.position || entity === body) continue;
    if (player.gamemode === SPECTATOR || !isEntityPresent(bot.entities, entity)) continue;
    if (visible(entity)) result.citizens.push(place(username, entity.position));
  }
  result.citizens.sort(byDistance);

  const creatures = Object.values(bot.entities)
    .flatMap((entity) => {
      if (!entity?.position || entity === body || !isEntityPresent(bot.entities, entity)) return [];
      const list = creatureList(bot, entity);
      const sighting = list && place(entity.name!, entity.position);
      return sighting && sighting.distance <= SIGHT_RANGE ? [{ entity, list, sighting }] : [];
    })
    .sort((a, b) => byDistance(a.sighting, b.sighting))
    .slice(0, MAX_CREATURES);
  for (const { entity, list, sighting } of creatures)
    if (visible(entity)) result[list].push(sighting);
  return result;
}
