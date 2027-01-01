import { directionTo } from "@civ/minecraft-adapter";
import type { OwnSighting, Sighting, Vec3 } from "@civ/shared";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { botWorldGetter, hasLineOfSight, type SkillContext } from "@civ/skills";
import {
  communityPhysicalState,
  physicalBlockKey,
  type CitizenPhysicalState,
  type PhysicalAsset,
} from "./community-physical-state.js";
import type { CivilizationStore } from "./store.js";
import { blockNameAt, usableSettlementChest, verifyWorkstation } from "./workstations.js";

export type OwnPlaceKind = "chest" | "bed" | "farm";
export type OwnPlace = {
  kind: OwnPlaceKind;
  cells: PhysicalAsset[];
  nearest: Vec3;
  /** What it last saw in this chest. */
  contents?: Record<string, number>;
};

const NAMES: Record<OwnPlaceKind, string> = { chest: "chest", bed: "bed", farm: "farm plot" };
/** Near enough to notice, by day or night, that something is gone. */
const NOTICE_BLOCKS = 8;
/** An untended or trampled plot turns back into soil and is still the citizen's plot. */
const PLOT_SOIL = new Set(["farmland", "dirt", "grass_block"]);

const isKind = (kind: string): kind is OwnPlaceKind => Object.hasOwn(NAMES, kind);

/** Whether the place still stands here. Undefined where the world is not loaded. */
function stands(ctx: SkillContext, { kind, position }: PhysicalAsset): boolean | undefined {
  const name = blockNameAt(ctx, position);
  if (name === undefined) return undefined;
  if (kind === "chest") return verifyWorkstation(ctx, position, "chest");
  return kind === "bed" ? name.endsWith("_bed") : PLOT_SOIL.has(name);
}

/** A bed fills two cells and a plot nine: cells of one kind that touch are one place. */
function grouped(cells: PhysicalAsset[]): PhysicalAsset[][] {
  const left = new Set(cells);
  const groups: PhysicalAsset[][] = [];
  for (const first of cells) {
    if (!left.delete(first)) continue;
    const group = [first];
    for (const { kind, position: a } of group) {
      if (kind === "chest") break;
      for (const other of left) {
        const b = other.position;
        if (other.kind !== kind || a.y !== b.y) continue;
        if (Math.abs(a.x - b.x) > 1 || Math.abs(a.z - b.z) > 1) continue;
        left.delete(other);
        group.push(other);
      }
    }
    groups.push(group);
  }
  return groups;
}

/** The citizen's own recorded things in this dimension: never what it was only granted, nor what is its group's. */
function recorded(
  ctx: SkillContext,
  store: CivilizationStore,
): { physical: CitizenPhysicalState; places: PhysicalAsset[][] } | undefined {
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!ctx.citizenId || !dimension || !store.hasScopedOwnership()) return undefined;
  const physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  const shared = new Set(
    physical
      .usableChests()
      .filter((asset) => asset.groupOnly)
      .map((asset) => asset.key),
  );
  const cells = physical
    .accessibleAssets()
    .filter(
      (asset) =>
        isKind(asset.kind) &&
        !shared.has(asset.key) &&
        asset.ownerId === ctx.citizenId &&
        asset.key === physicalBlockKey(dimension, asset.position) &&
        (asset.kind !== "chest" || usableSettlementChest(store, asset.position)),
    );
  return { physical, places: grouped(cells) };
}

/**
 * The citizen's own chests, beds and farm plots that it still has reason to believe in, nearest first. Looking also
 * learns: a place close by and in plain sight that is gone is remembered as gone until it is seen standing again.
 * Ownership is not touched.
 */
export function ownPlaces(ctx: SkillContext, store: CivilizationStore): OwnPlace[] {
  const own = recorded(ctx, store);
  const here = ctx.body.position();
  if (!own || !here) return [];
  const eye = { ...here, y: here.y + 1.6 };
  const away = ({ x, y, z }: Vec3) => Math.hypot(x + 0.5 - here.x, y - here.y, z + 0.5 - here.z);
  const inPlainSight = ({ position }: PhysicalAsset) =>
    away(position) <= NOTICE_BLOCKS && hasLineOfSight(eye, position, botWorldGetter(ctx.bot));
  for (const place of own.places) if (place.some(inPlainSight)) learn(ctx, own.physical, place);
  const missing = own.physical.missingAssets();
  return own.places
    .map((place) => place.filter((cell) => !missing.has(cell.key)))
    .filter((place) => place.length > 0)
    .map((cells) => ({
      kind: cells[0]!.kind as OwnPlaceKind,
      cells,
      nearest: cells.map((cell) => cell.position).sort((a, b) => away(a) - away(b))[0]!,
      ...(cells[0]!.kind === "chest"
        ? { contents: own.physical.chestContents(cells[0]!.key) }
        : {}),
    }))
    .sort((a, b) => away(a.nearest) - away(b.nearest));
}

function learn(ctx: SkillContext, physical: CitizenPhysicalState, place: PhysicalAsset[]): void {
  for (const cell of place) {
    const standing = stands(ctx, cell);
    if (standing !== undefined) physical.noteMissing(cell.key, !standing);
  }
}

/** For an action that has just failed because the thing it went to use is not there: the citizen now knows. */
export function noteGone(ctx: SkillContext, store: CivilizationStore, kind: OwnPlaceKind): void {
  const own = recorded(ctx, store);
  if (!own) return;
  for (const place of own.places) if (place[0]!.kind === kind) learn(ctx, own.physical, place);
}

/** For a transfer that has just shown what a chest holds: the citizen remembers it. */
export function noteContents(
  ctx: SkillContext,
  store: CivilizationStore,
  chest: Vec3,
  contents: Record<string, number> | undefined,
): void {
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!contents || !ctx.citizenId || !dimension || !store.hasScopedOwnership()) return;
  communityPhysicalState(store)
    .forCitizen(ctx.citizenId)
    .noteChestContents(physicalBlockKey(dimension, chest), contents);
}

/** The shelter it has begun or finished for itself, as last recorded. Nothing before its site is chosen. */
export function ownShelter(
  ctx: SkillContext,
  store: CivilizationStore,
): { placed: number; total: number; finished: boolean; at: Sighting } | undefined {
  const here = ctx.body.position();
  if (!here || !ctx.citizenId || !store.hasScopedOwnership()) return undefined;
  const saved = communityPhysicalState(store).forCitizen(ctx.citizenId).loadConstructionProject();
  if (!saved) return undefined;
  const { type, status, site, placed, total } = JSON.parse(saved) as {
    type?: string;
    status?: string;
    site?: Vec3;
    placed?: number;
    total?: number;
  };
  if (type !== "STARTER_SHELTER" || !site || !total || status === "CANCELLED") return undefined;
  const at = { x: site.x + 0.5, y: site.y, z: site.z + 0.5 };
  return {
    placed: Math.min(placed ?? 0, total),
    total,
    finished: status === "COMPLETED",
    at: {
      name: "shelter",
      distance: Math.hypot(at.x - here.x, at.y - here.y, at.z - here.z),
      direction: directionTo(here, at),
    },
  };
}

/** The same places as the prompt tells them. */
export function describeOwnPlaces(here: Vec3 | undefined, places: OwnPlace[]): OwnSighting[] {
  if (!here) return [];
  return places.map(({ kind, nearest, contents }) => {
    const at = { x: nearest.x + 0.5, y: nearest.y, z: nearest.z + 0.5 };
    return {
      name: NAMES[kind],
      distance: Math.hypot(at.x - here.x, at.y - here.y, at.z - here.z),
      direction: directionTo(here, at),
      ...(contents
        ? {
            contents,
            hasFood: Object.keys(contents).some(
              (name) => contents[name]! > 0 && minecraftKnowledge().isFood(name),
            ),
          }
        : {}),
    };
  });
}
