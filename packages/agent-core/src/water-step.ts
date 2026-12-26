/**
 * The way out of water whose banks are all too high: one block that the citizen carries, set into the water as a step.
 * It is part of the body's reflex, not a decision. It runs only when no shore in reach can be climbed, breaks nothing,
 * places at most one block per escape, and goes through the ordinary placing with all its checks.
 */
import {
  chooseWaterStep,
  dropWaterStep,
  isBesideWaterStep,
  isSurfacing,
  whilePlacingStep,
} from "@civ/minecraft-adapter";
import type { ActionResult, Vec3 } from "@civ/shared";
import { claimPlaced, placeBlock, type SkillContext } from "@civ/skills";
import { Vec3 as Vec3Class } from "vec3";
import { cellClaimKey } from "./claims.js";
import { GROUND_CLAIM_KIND } from "./construction-site-select.js";
import type { PlannedTask } from "./planner.js";
import type { SettlementRuntime } from "./settlement-runtime.js";
import type { CivilizationStore } from "./store.js";

/** Plentiful and natural, the least useful first. */
const SOIL = ["dirt", "coarse_dirt", "rooted_dirt"];
const STONE = [
  "netherrack",
  "tuff",
  "granite",
  "diorite",
  "andesite",
  "cobbled_deepslate",
  "cobblestone",
];
/** Actions that may be about to use up stone. */
const CRAFTS = new Set(["craftItem", "obtainItem", "buildStructure"]);

/** What untouched land is made of. Anything else nearby may be somebody's work, or a path. */
const LAND = new Set([
  ...["air", "cave_air", "water", "grass_block", "dirt", "coarse_dirt", "rooted_dirt", "podzol"],
  ...["mycelium", "mud", "clay", "sand", "red_sand", "gravel", "sandstone", "red_sandstone"],
  ...["stone", "granite", "diorite", "andesite", "deepslate", "tuff", "calcite", "dripstone_block"],
  ...["pointed_dripstone", "moss_block", "moss_carpet", "snow", "snow_block", "ice", "packed_ice"],
  ...[
    "short_grass",
    "tall_grass",
    "fern",
    "large_fern",
    "dead_bush",
    "bush",
    "leaf_litter",
    "vine",
  ],
  ...["dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "oxeye_daisy", "cornflower"],
  ...["lily_of_the_valley", "sunflower", "lilac", "rose_bush", "peony", "wildflowers", "lily_pad"],
  ...["red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "firefly_bush", "pink_petals"],
  ...["brown_mushroom", "red_mushroom", "kelp", "kelp_plant", "seagrass", "tall_seagrass"],
]);
const NEAR = 5;
const HOME_NEAR = 10;
/** Water this small may be a source that somebody made. */
const SMALL_WATER = 4;
const REACH_WAIT_MS = 8_000;
const PLACE_LIMIT_MS = 15_000;
const LATE_BLOCK_MS = 5_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Why no block may be set here, or nothing. Whatever cannot be checked counts as refused. */
function groundRefused(
  ctx: SkillContext,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  at: Vec3,
): string | undefined {
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!dimension) return "the ground around it could not be checked";
  const names = new Map<string, string>();
  for (let x = at.x - NEAR; x <= at.x + NEAR; x += 1)
    for (let z = at.z - NEAR; z <= at.z + NEAR; z += 1)
      for (let y = at.y - 2; y <= at.y + 8; y += 1) {
        const name = ctx.bot.blockAt(new Vec3Class(x, y, z))?.name;
        if (!name) return "the ground around it has not loaded";
        names.set(`${x},${y},${z}`, name);
      }
  const present = new Set(names.values());
  for (const name of present) {
    if (LAND.has(name) || name.endsWith("_leaves")) continue;
    // A log belongs to a tree only where its leaves are near.
    const wood = /^(?!stripped_)(.+)_log$/.exec(name)?.[1];
    if (wood && present.has(`${wood}_leaves`)) continue;
    return `${name} near the bank may be somebody's`;
  }
  const small = [[at.x, at.z]];
  for (const [x, z] of small)
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const [nx, nz] = [x! + dx!, z! + dz!];
      if (small.length > SMALL_WATER || small.some(([sx, sz]) => sx === nx && sz === nz)) continue;
      if (names.get(`${nx},${at.y},${nz}`) === "water") small.push([nx, nz]);
    }
  if (small.length <= SMALL_WATER) return "such a small pool may be somebody's water source";
  try {
    for (let x = at.x - NEAR; x <= at.x + NEAR; x += 1)
      for (let z = at.z - NEAR; z <= at.z + NEAR; z += 1)
        if (runtime.claims.ownerOf(GROUND_CLAIM_KIND, cellClaimKey(x, 0, z)))
          return "the ground is claimed for a building";
    const near = (cell: Vec3, distance: number) =>
      Math.max(Math.abs(cell.x - at.x), Math.abs(cell.y - at.y), Math.abs(cell.z - at.z)) <=
      distance;
    const homes = store.db
      .prepare(
        `SELECT origin_x x, origin_y y, origin_z z FROM homes WHERE dimension=@dimension
         UNION ALL SELECT entrance_x, entrance_y, entrance_z FROM homes WHERE dimension=@dimension AND entrance_x IS NOT NULL
         UNION ALL SELECT household_chest_x, household_chest_y, household_chest_z FROM homes
           WHERE dimension=@dimension AND household_chest_x IS NOT NULL
         UNION ALL SELECT bed_x, bed_y, bed_z FROM home_memberships JOIN homes ON homes.id=home_id WHERE dimension=@dimension`,
      )
      .all({ dimension }) as Vec3[];
    if (homes.some((cell) => near(cell, HOME_NEAR))) return "a home is near";
    const assets = tableExists(store, "physical_assets")
      ? (store.db
          .prepare("SELECT resource_key, position_json FROM physical_assets")
          .all() as Array<{
          resource_key: string;
          position_json: string;
        }>)
      : [];
    for (const asset of assets)
      if (
        (JSON.parse(asset.resource_key) as [string])[0] === dimension &&
        near(JSON.parse(asset.position_json) as Vec3, NEAR)
      )
        return "somebody's property is near";
    for (const table of ["community_building_projects", "citizen_construction_projects"]) {
      if (!tableExists(store, table)) continue;
      const rows = store.db.prepare(`SELECT project_json FROM ${table}`).all() as Array<{
        project_json: string;
      }>;
      for (const row of rows) {
        const site = (JSON.parse(row.project_json) as { site?: Vec3 } | null)?.site;
        if (site && near(site, HOME_NEAR)) return "a building site is near";
      }
    }
  } catch {
    return "who owns the ground could not be checked";
  }
  return undefined;
}

function tableExists(store: CivilizationStore, name: string): boolean {
  return Boolean(
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  );
}

/** A carried block that nothing is waiting for. */
function spareBlock(
  ctx: SkillContext,
  plan: PlannedTask,
  runtime: SettlementRuntime,
): string | undefined {
  const usable = CRAFTS.has(plan.action) ? SOIL : [...SOIL, ...STONE];
  const own = ctx.citizenId ? runtime.forCitizen(ctx.citizenId) : runtime;
  return usable.find((name) => {
    const held = ctx.bot.inventory
      .items()
      .filter((item) => item.name === name)
      .reduce((sum, item) => sum + item.count, 0);
    const kept =
      Math.max(runtime.reservations.reservedOf(name), own.reservations.reservedOf(name)) +
      (ctx.reservations?.reservedOf(name) ?? 0);
    return held > kept;
  });
}

/** Sets the step. Returns nothing when it stands, or in plain words why it does not. */
export async function stepOutOfWater(
  ctx: SkillContext,
  plan: PlannedTask,
  store: CivilizationStore,
  runtime: SettlementRuntime,
  /** Runs the work with the citizen's placing rights. */
  scoped: (work: (ctx: SkillContext) => Promise<ActionResult>) => Promise<ActionResult>,
): Promise<string | undefined> {
  const { bot } = ctx;
  const item = spareBlock(ctx, plan, runtime);
  if (!item) return "every bank is too high, and I carry no spare dirt or stone for a step";
  const refused = (at: Vec3) => groundRefused(ctx, store, runtime, at);
  const step = chooseWaterStep(bot, refused);
  if (typeof step === "string") return `no step may be placed: ${step}`;
  const { at, hold } = step;
  const standing = () => {
    const stands = bot.blockAt(new Vec3Class(at.x, at.y, at.z))?.boundingBox === "block";
    if (stands) step.placed = true;
    return stands;
  };
  if (standing()) return undefined;
  if (step.placed) return "the one step for this escape is gone again";
  const until = async (ms: number, met: () => boolean) => {
    for (const end = Date.now() + ms; !met() && Date.now() < end; await pause(50))
      if (ctx.signal?.aborted || !isSurfacing(bot)) break;
    return met();
  };
  if (!(await until(REACH_WAIT_MS, () => isBesideWaterStep(bot, step))))
    return "could not float up to the bank";
  // The world may have changed since the place was chosen.
  const changed = refused(at);
  if (changed) {
    dropWaterStep(bot);
    return `no step may be placed: ${changed}`;
  }

  step.sent = true;
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), PLACE_LIMIT_MS);
  try {
    const result = await whilePlacingStep(bot, () =>
      scoped(async (placing) => {
        const placed = await placeBlock(
          {
            ...placing,
            timeoutMs: 500,
            signal: placing.signal ? AbortSignal.any([placing.signal, limit.signal]) : limit.signal,
          },
          item,
          at,
          undefined,
          { cell: hold, accepts: () => isBesideWaterStep(bot, step) },
        );
        if (placed.success || placed.code === "ACCESS_DENIED") return placed;
        // On a slow server the block can still come after placing has given up on it.
        const name = () => bot.blockAt(new Vec3Class(at.x, at.y, at.z))?.name;
        if (!(await until(LATE_BLOCK_MS, () => name() === item))) return placed;
        // It serves as a step whoever placed it, but only our own is recorded as ours.
        if ((await claimPlaced(bot, at, item)) !== false) placing.onBlockPlaced?.(item, at);
        return { success: true, data: { name: item, position: at }, durationMs: 0 };
      }),
    );
    if (standing() || result.success) {
      step.placed = true;
      console.log(`[diag water] placed ${item} at ${at.x},${at.y},${at.z} as a step`);
      return undefined;
    }
    return `the step was not placed: ${result.error}`;
  } finally {
    clearTimeout(timer);
  }
}
