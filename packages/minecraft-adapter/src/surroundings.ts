import type { Bot } from "mineflayer";
import {
  HOSTILE_MOB_NAMES,
  VIEW_PARTS,
  isEntityPresent,
  type BlockGroup,
  type Sighting,
  type Surroundings,
  type Vec3,
  type ViewPart,
} from "@civ/shared";
import { Vec3 as Vec3Class } from "vec3";

/** How far a citizen looks, for blocks, creatures and citizens alike. */
export const SIGHT_RANGE = 32;
/** Rays in every direction, about 2 degrees apart: one block's width at the full range. */
const RAYS = 10_000;
/** Order of the rays: far apart one after another, so stopping early thins the view evenly. Shares no factor with RAYS. */
const RAY_ORDER = 6_181;
/**
 * Cells all rays together may pass. Flat open ground, the usual widest view, takes about 288,000; a cliff edge, or
 * floating in clear water or air, can take up to 480,000 and is cut short. Any cut is reported in `incomplete`.
 */
const RAY_STEPS = 350_000;
/** Creatures checked, hostile ones first and then the nearest, so a mob farm cannot make one look run long. */
const MAX_CREATURES = 200;
/** Block reads one look may spend on finding open sky. */
const SKY_READS = 5_000;
/** Cells that light may be spread through from the lamps in sight. */
const LAMPLIGHT_CELLS = 8_000;
/** Things noted along one line of sight. */
const NOTES_PER_RAY = 8;
/** Light level, 0 to 15, below which a thing cannot be made out. Open ground at midnight is exactly 4. */
export const MIN_LIGHT = 4;
/** What a citizen can still make out in the dark, or where the light is not known. */
export const DARK_RANGE = 3;
const EYE_HEIGHT = 1.62;
const HIGHEST_Y = 320;

const DIRECTIONS = (() => {
  const all = new Float64Array(RAYS * 3);
  const turn = Math.PI * (3 - Math.sqrt(5));
  for (let n = 0; n < RAYS; n += 1) {
    const i = (n * RAY_ORDER) % RAYS;
    const y = 1 - (2 * i + 1) / RAYS;
    const flat = Math.sqrt(1 - y * y);
    all.set([Math.cos(turn * i) * flat, y, Math.sin(turn * i) * flat], n * 3);
  }
  return all;
})();

type Kind = {
  name: string;
  /** Sight passes through. Anything not known to let it through stops it, including unloaded chunks. */
  through: boolean;
  /** Light level it gives off. */
  glow: number;
  group?: BlockGroup;
};
const UNKNOWN: Kind = { name: "", through: false, glow: 0 };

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

type StateInfo = {
  name: string;
  boundingBox?: string;
  minStateId?: number;
  emitLight?: number;
  states?: Array<{ name: string; num_values: number }>;
};

/** Whether a block with an on/off "lit" state is lit; undefined for every other block. */
function isLit({ states = [] }: StateInfo, variant: number): boolean | undefined {
  let rest = variant;
  for (const { name, num_values: values } of [...states].reverse()) {
    // Minecraft numbers "true" before "false".
    if (name === "lit") return rest % values === 0;
    rest = Math.floor(rest / values);
  }
  return undefined;
}

function classify(info: StateInfo | undefined, stateId: number): Kind {
  if (!info) return UNKNOWN;
  const variant = stateId - (info.minStateId ?? stateId);
  // Infested and waxed blocks look exactly like the plain ones, so the citizen is not told the difference.
  const plain = info.name.replace(/^(infested|waxed)_/, "");
  const lit = isLit(info, variant);
  const group = GROUPS.find(([, pattern]) => pattern.test(plain))?.[0];
  const unlit = lit === false && group === "light sources";
  // The block list gives the light of the usual state, which for these is unlit.
  const usual =
    info.emitLight || (plain === "redstone_lamp" ? 15 : /furnace|smoker/.test(plain) ? 13 : 0);
  return {
    name: unlit ? `unlit ${plain}` : plain,
    through: letsSightThrough(plain, info.boundingBox, variant),
    glow: lit === false || (lit === undefined && !info.emitLight) ? 0 : usual,
    group: unlit ? "building blocks" : group,
  };
}

/** What following sight needs to know of a kind, as bits, so that it need not open the kind at every cell. */
const THROUGH = 1;
const GROUPED = 2;
const GLOWS = 4;

function traitsOf(kind: Kind): number {
  return (kind.through ? THROUGH : 0) | (kind.group ? GROUPED : 0) | (kind.glow ? GLOWS : 0);
}

/** How far along a line, at `per` a block, the first cell face lies. A named function: `walk` calls it for every ray. */
function toFace(from: number, towards: number, per: number): number {
  if (towards === 0) return Infinity;
  const into = from - Math.floor(from);
  return (towards < 0 ? into : 1 - into) * per;
}

type LightSection = object | null;
type Column = {
  minY?: number;
  getBlockStateId(pos: Vec3Class): number;
  getSkyLight(pos: Vec3Class): number;
  getBlockLight(pos: Vec3Class): number;
  /** One entry per 16 layers, from one below the world to one above it. Null where the server sent nothing. */
  skyLightSections?: LightSection[];
  blockLightSections?: LightSection[];
};
type Box = readonly number[];

const REACH = SIGHT_RANGE + 1;
const SIDE = REACH * 2 + 1;
const LAYER = SIDE * SIDE;
const NEIGHBOURS = [1, -1, SIDE, -SIDE, LAYER, -LAYER] as const;

/** How much night, rain and thunder take from sky light: 0 at noon, 11 at midnight. An unknown time counts as night. */
export function skyDimming(timeOfDay: number | undefined, raining: boolean, thunder: boolean) {
  if (timeOfDay === undefined) return 11;
  const turn = (((timeOfDay / 24_000 - 0.25) % 1) + 1) % 1;
  const angle = turn + (0.5 - Math.cos(turn * Math.PI) / 2 - turn) / 3;
  const sun = 0.5 + 2 * Math.min(0.25, Math.max(-0.25, Math.cos(angle * 2 * Math.PI)));
  return Math.trunc((1 - sun * (raining ? 11 / 16 : 1) * (thunder ? 11 / 16 : 1)) * 11);
}

/** The blocks around one eye position. Cells are numbered along x, then z, then y. */
class SightVolume {
  /** Index into `kinds`, one higher; 0 is a cell not read yet. */
  private readonly cells = new Uint16Array(SIDE ** 3);
  private readonly lamplight = new Uint8Array(SIDE ** 3);
  /** Light of the cells asked about so far, two higher; 1 where it is not known, 0 where it was not asked. */
  private readonly light = new Uint8Array(SIDE ** 3);
  /** For each cell, a bit for every side from which it was noted already. */
  private readonly notedSides = new Uint8Array(SIDE ** 3);
  readonly kinds: Kind[] = [UNKNOWN];
  private readonly traits: number[] = [traitsOf(UNKNOWN)];
  private readonly kindByState = new Map<number, number>();
  private readonly columns: Array<Column | null | undefined> = [];
  private readonly x0: number;
  private readonly y0: number;
  private readonly z0: number;
  private readonly at = new Vec3Class(0, 0, 0);
  readonly eyeCell = (REACH * SIDE + REACH) * SIDE + REACH;
  /** Solid parts of the block the eyes are in, such as a closed door. Undefined when nothing is in the way. */
  private readonly aroundEye?: readonly Box[];
  /** Cells noted by all walks so far, each once for every side it was seen from, and the cell sight came from. */
  readonly noted: number[] = [];
  readonly notedFrom: number[] = [];
  /** Noted cells that give off light. */
  readonly lamps = new Set<number>();
  /** The last open cell of the last walk. */
  end = this.eyeCell;
  /** Set when a line of sight came upon more things than it may note. */
  notesCut = false;
  /** Set when lamp light was not spread all the way. */
  lamplightCut = false;
  /** Cells passed by all walks so far. */
  steps = 0;
  /** Set once light was asked for where the server had sent none. */
  lightUnknown = false;

  constructor(
    private readonly bot: Bot,
    readonly eye: Vec3,
    private readonly dimming: number | undefined,
  ) {
    this.x0 = Math.floor(eye.x) - REACH;
    this.y0 = Math.floor(eye.y) - REACH;
    this.z0 = Math.floor(eye.z) - REACH;
    const inside = this.kind(this.eyeCell);
    if (!inside.through) {
      const shapes = bot.blockAt(new Vec3Class(eye.x, eye.y, eye.z))?.shapes as Box[] | undefined;
      // Without a known solid shape, as in lava, nothing can be seen.
      this.aroundEye = shapes?.length ? shapes : [[0, 0, 0, 1, 1, 1]];
    }
  }

  private column(x: number, z: number): Column | null {
    const index = ((z >> 4) - (this.z0 >> 4)) * 8 + ((x >> 4) - (this.x0 >> 4));
    return (this.columns[index] ??=
      (this.bot.world.getColumn(x >> 4, z >> 4) as Column | undefined) ?? null);
  }

  private read(x: number, y: number, z: number): number {
    const column = this.column(x, z);
    // The world itself answers "air" for a chunk that is not loaded.
    if (!column) return 0;
    const stateId = column.getBlockStateId(this.at.set(x & 15, y, z & 15));
    let kind = this.kindByState.get(stateId);
    if (kind === undefined) {
      const states = this.bot.registry.blocksByStateId as Record<number, StateInfo | undefined>;
      const found = classify(states[stateId], stateId);
      kind = this.kinds.push(found) - 1;
      this.traits.push(traitsOf(found));
      this.kindByState.set(stateId, kind);
    }
    return kind;
  }

  positionOf(cell: number): Vec3 {
    return {
      x: this.x0 + (cell % SIDE),
      y: this.y0 + Math.floor(cell / LAYER),
      z: this.z0 + Math.floor((cell % LAYER) / SIDE),
    };
  }

  private kindIndex(cell: number): number {
    let stored = this.cells[cell]!;
    if (stored === 0) {
      const { x, y, z } = this.positionOf(cell);
      this.cells[cell] = stored = this.read(x, y, z) + 1;
    }
    return stored - 1;
  }

  kind(cell: number): Kind {
    return this.kinds[this.kindIndex(cell)]!;
  }

  /** Any height above the volume too, for looking up at the sky. */
  kindAt(x: number, y: number, z: number): Kind {
    return this.kinds[this.read(x, y, z)]!;
  }

  /**
   * Follows sight one cell face at a time, so it cannot slip between two blocks that touch at an edge, and stops at the
   * first block it cannot pass. True when nothing blocked it within `length`. With `note`, records what it comes upon.
   */
  walk(dx: number, dy: number, dz: number, length: number, note = false): boolean {
    const { eye, cells, traits, notedSides } = this;
    let cell = this.eyeCell;
    this.end = cell;
    if (this.aroundEye?.some((box) => this.crosses(box, dx, dy, dz, length))) return false;
    const stepX = dx < 0 ? -1 : 1;
    const stepY = dy < 0 ? -LAYER : LAYER;
    const stepZ = dz < 0 ? -SIDE : SIDE;
    const sideX = dx < 0 ? 1 : 2;
    const sideY = dy < 0 ? 4 : 8;
    const sideZ = dz < 0 ? 16 : 32;
    const perX = Math.abs(1 / dx);
    const perY = Math.abs(1 / dy);
    const perZ = Math.abs(1 / dz);
    let nextX = toFace(eye.x, dx, perX);
    let nextY = toFace(eye.y, dy, perY);
    let nextZ = toFace(eye.z, dz, perZ);
    let before = this.kindIndex(cell);
    let from = cell;
    let side = 0;
    let steps = 0;
    let notes = 0;
    let clear = true;
    for (;;) {
      if (nextX <= nextY && nextX <= nextZ) {
        if (nextX > length) break;
        cell += stepX;
        nextX += perX;
        side = sideX;
      } else if (nextY <= nextZ) {
        if (nextY > length) break;
        cell += stepY;
        nextY += perY;
        side = sideY;
      } else {
        if (nextZ > length) break;
        cell += stepZ;
        nextZ += perZ;
        side = sideZ;
      }
      steps += 1;
      const stored = cells[cell]!;
      const index = stored === 0 ? this.kindIndex(cell) : stored - 1;
      const trait = traits[index]!;
      const through = (trait & THROUGH) !== 0;
      // Of a stretch of the same thing, such as water, only the near side.
      if (note && (!through || ((trait & GROUPED) !== 0 && index !== before))) {
        if (notes < NOTES_PER_RAY || !through) {
          notes += 1;
          // Seen from the same side again, it says nothing new.
          if ((notedSides[cell]! & side) === 0) {
            notedSides[cell]! |= side;
            this.noted.push(cell);
            this.notedFrom.push(from);
            if (trait & GLOWS) this.lamps.add(cell);
          }
        } else this.notesCut = true;
      }
      if (!through) {
        clear = false;
        break;
      }
      before = index;
      from = cell;
    }
    this.end = from;
    this.steps += steps;
    return clear;
  }

  private crosses(box: Box, dx: number, dy: number, dz: number, length: number): boolean {
    const { eye } = this;
    const from = [eye.x - Math.floor(eye.x), eye.y - Math.floor(eye.y), eye.z - Math.floor(eye.z)];
    const along = [dx, dy, dz];
    let enter = 0;
    let leave = length;
    for (let axis = 0; axis < 3; axis += 1) {
      const low = box[axis]! - from[axis]!;
      const high = box[axis + 3]! - from[axis]!;
      if (along[axis] === 0) {
        if (low > 0 || high < 0) return false;
        continue;
      }
      const a = low / along[axis]!;
      const b = high / along[axis]!;
      enter = Math.max(enter, Math.min(a, b));
      leave = Math.min(leave, Math.max(a, b));
    }
    return enter <= leave;
  }

  /**
   * Spreads the light of the lamps in sight, one level less per block. The server does not send new light data to a
   * player that is already near when a torch is placed, so the loaded data alone would leave that place dark.
   */
  spreadLamplight(): void {
    const byLevel: number[][] = Array.from({ length: 16 }, () => []);
    for (const lamp of this.lamps) {
      const { glow } = this.kind(lamp);
      const { x, y, z } = this.positionOf(lamp);
      const sent = this.column(x, z)?.getBlockLight(this.at.set(x & 15, y, z & 15)) ?? 0;
      // The server's own light already holds this lamp, and so what it lights.
      if (sent >= glow) continue;
      if (glow >= MIN_LIGHT && this.lamplight[lamp]! < glow) {
        this.lamplight[lamp] = glow;
        byLevel[glow]!.push(lamp);
      }
    }
    let left = LAMPLIGHT_CELLS;
    for (let level = 15; level > MIN_LIGHT; level -= 1)
      for (const cell of byLevel[level]!) {
        if ((left -= 1) < 0) {
          this.lamplightCut = true;
          return;
        }
        const x = cell % SIDE;
        const z = Math.floor(cell / SIDE) % SIDE;
        if (x === 0 || x === SIDE - 1 || z === 0 || z === SIDE - 1) continue;
        for (const step of NEIGHBOURS) {
          const next = cell + step;
          if (next < 0 || next >= this.cells.length || this.lamplight[next]! >= level - 1) continue;
          if (!this.kind(next).through) continue;
          this.lamplight[next] = level - 1;
          byLevel[level - 1]!.push(next);
        }
      }
  }

  /** Sky light as at noon. Undefined when the server sent none for this chunk. */
  skyLightAt({ x, y, z }: Vec3): number | undefined {
    const column = this.column(x, z);
    const sky = column?.skyLightSections;
    if (!column || !sky?.some(Boolean)) return undefined;
    const minY = column.minY ?? 0;
    const section = ((y - minY) >> 4) + 1;
    let known = Math.max(0, section);
    while (known < sky.length && !sky[known]) known += 1;
    if (known >= sky.length) return 15;
    // As the game does for a stretch it was sent nothing for: the light just above it, or else open sky.
    const from = known === section ? y : minY + (known - 1) * 16;
    return column.getSkyLight(this.at.set(x & 15, from, z & 15));
  }

  /** Light level in an open cell now. Undefined when the server sent no light for this chunk. Lamps are spread first. */
  private lightIn(cell: number): number | undefined {
    const known = this.light[cell]!;
    if (known !== 0) return known === 1 ? undefined : known - 2;
    const light = this.readLight(cell);
    this.light[cell] = light === undefined ? 1 : light + 2;
    return light;
  }

  private readLight(cell: number): number | undefined {
    if (this.lamplight[cell]! >= MIN_LIGHT) return this.lamplight[cell]!;
    const position = this.positionOf(cell);
    const { x, y, z } = position;
    const column = this.column(x, z);
    if (!column) return undefined;
    const lampsKnown = column.blockLightSections?.some(Boolean) ?? false;
    const fromLamps = column.getBlockLight(this.at.set(x & 15, y, z & 15));
    if (fromLamps >= MIN_LIGHT) return fromLamps;
    const fromSky = this.skyLightAt(position);
    if (this.dimming === undefined)
      return lampsKnown || fromSky !== undefined ? fromLamps : undefined;
    return fromSky === undefined ? undefined : Math.max(fromLamps, fromSky - this.dimming);
  }

  /** Enough light to make something out from here: `cell` is the open one it is in, or is seen through. */
  isLit(cell: number, point: Vec3): boolean {
    const { eye } = this;
    if (Math.hypot(point.x - eye.x, point.y - eye.y, point.z - eye.z) <= DARK_RANGE) return true;
    const light = this.lightIn(cell);
    if (light === undefined) this.lightUnknown = true;
    return light !== undefined && light >= MIN_LIGHT;
  }

  canSee(point: Vec3): boolean {
    const dx = point.x - this.eye.x;
    const dy = point.y - this.eye.y;
    const dz = point.z - this.eye.z;
    const length = Math.hypot(dx, dy, dz);
    if (length === 0) return true;
    return (
      length <= SIGHT_RANGE &&
      this.walk(dx / length, dy / length, dz / length, length) &&
      this.isLit(this.end, point)
    );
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

/** The weather where open sky is in sight. "cut" when the search ran out before it found any. */
function weatherIn(
  volume: SightVolume,
  bot: Bot,
  /** Open cells, at most one from each column of blocks. */
  ends: readonly number[],
): Surroundings["weather"] | "cut" {
  // Under open sky the server's sky light is full. The rest are tried last, in case a roof was only just opened.
  const likely: Vec3[] = [];
  const unlikely: Vec3[] = [];
  for (const end of ends) {
    const cell = volume.positionOf(end);
    ((volume.skyLightAt(cell) ?? 15) === 15 ? likely : unlikely).push(cell);
  }
  let reads = 0;
  for (const [index, cell] of [...likely, ...unlikely].entries()) {
    let open = true;
    for (let y = cell.y; open && y < HIGHEST_Y; y += 1) {
      if ((reads += 1) > SKY_READS) return index < likely.length ? "cut" : undefined;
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
  const place = (name: string, at: Vec3): Sighting => ({
    name,
    distance: Math.hypot(at.x - feet.x, at.y - feet.y, at.z - feet.z),
    direction: directionTo(feet, at),
  });
  const byDistance = (a: Sighting, b: Sighting) => a.distance - b.distance;

  const dimension = bot.game?.dimension?.replace(/^minecraft:/, "");
  const overworld = dimension === "overworld";
  const timeOfDay = bot.time?.timeOfDay ?? undefined;
  const raining = Boolean(bot.isRaining);
  const dimming = overworld
    ? skyDimming(timeOfDay, raining, raining && bot.thunderState > 0)
    : undefined;
  const volume = new SightVolume(bot, eye, dimming);
  const result: Surroundings = {
    range: SIGHT_RANGE,
    timeOfDay: overworld ? timeOfDay : undefined,
    incomplete: [],
    hostiles: [],
    animals: [],
    otherCreatures: [],
    citizens: [],
    blocks: [],
  };

  const { noted, notedFrom } = volume;
  const ends = [volume.eyeCell];
  const columnsSeen = new Uint8Array(LAYER);
  columnsSeen[volume.eyeCell % LAYER] = 1;
  if (volume.kind(volume.eyeCell).group) {
    noted.push(volume.eyeCell);
    notedFrom.push(volume.eyeCell);
  }
  const incomplete = new Set<ViewPart>();
  for (let i = 0; i < DIRECTIONS.length; i += 3) {
    if (volume.steps >= RAY_STEPS) {
      incomplete.add("blocks");
      break;
    }
    volume.walk(DIRECTIONS[i]!, DIRECTIONS[i + 1]!, DIRECTIONS[i + 2]!, SIGHT_RANGE, true);
    const column = volume.end % LAYER;
    if (columnsSeen[column] === 0) {
      columnsSeen[column] = 1;
      ends.push(volume.end);
    }
  }
  volume.spreadLamplight();

  const nearest = new Map<string, { group: BlockGroup; at: Vec3; squared: number }>();
  let dark = false;
  for (let n = 0; n < noted.length; n += 1) {
    const cell = noted[n]!;
    const kind = volume.kind(cell);
    // Plain ground is not listed, and only asked until the first dark place is known.
    if (!kind.group && dark) continue;
    const { x, y, z } = volume.positionOf(cell);
    const at = { x: x + 0.5, y: y + 0.5, z: z + 0.5 };
    const squared = (at.x - feet.x) ** 2 + (at.y - feet.y) ** 2 + (at.z - feet.z) ** 2;
    const known = nearest.get(kind.name);
    if (known && squared >= known.squared) continue;
    if (kind.glow < MIN_LIGHT && !volume.isLit(kind.through ? cell : notedFrom[n]!, at))
      dark ||= kind !== UNKNOWN;
    else if (kind.group) nearest.set(kind.name, { group: kind.group, at, squared });
  }
  if (volume.notesCut) incomplete.add("blocks");
  // Only the lamps' reach was cut, so it matters only where something was left out as dark.
  if (volume.lamplightCut && dark)
    for (const part of VIEW_PARTS) if (part !== "weather") incomplete.add(part);
  if (dark) result.unlit = volume.lightUnknown ? "unknown" : "dark";
  result.blocks = [...nearest]
    .map(([name, { group, at }]) => ({ ...place(name, at), group }))
    .sort(byDistance);
  if (overworld) {
    const weather = weatherIn(volume, bot, ends);
    if (weather !== "cut") result.weather = weather;
    if (weather === "cut" || (!weather && volume.steps >= RAY_STEPS)) incomplete.add("weather");
  }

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
      const distance = body.position.distanceTo(entity.position);
      const list = distance <= SIGHT_RANGE ? creatureList(bot, entity) : undefined;
      return list ? [{ entity, list, distance }] : [];
    })
    .sort(
      (a, b) =>
        Number(b.list === "hostiles") - Number(a.list === "hostiles") || a.distance - b.distance,
    );
  for (const { list } of creatures.slice(MAX_CREATURES)) incomplete.add(list);
  for (const { entity, list } of creatures.slice(0, MAX_CREATURES))
    if (visible(entity)) result[list].push(place(entity.name!, entity.position));
  result.incomplete = VIEW_PARTS.filter((part) => incomplete.has(part));
  return result;
}
