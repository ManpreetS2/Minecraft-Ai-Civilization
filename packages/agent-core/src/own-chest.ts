import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { canReceive, moveTo, withdrawItems, type SkillContext } from "@civ/skills";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { noteContents, noteGone, ownPlaces, type OwnPlace } from "./own-places.js";
import type { CivilizationStore } from "./store.js";
import { walkBackTo } from "./walk-back.js";
import {
  blockNameAt,
  sameBlock,
  usableSettlementChest,
  verifyWorkstation,
} from "./workstations.js";

/** Chests of each sort looked through for one choice, nearest first. */
const MAX_CHESTS = 3;
const MAX_LISTED = 12;

type OpenChest = (
  chest: Vec3,
  take: (ctx: SkillContext) => Promise<ActionResult>,
) => Promise<ActionResult>;

type Chest = { at: Vec3; whose: "own" | "group's" };

/** The chests of its current group's buildings that a citizen may use, nearest first, but for any it found gone. */
export function groupChests(ctx: SkillContext, store: CivilizationStore): Vec3[] {
  const here = ctx.body.position();
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!ctx.citizenId || !here || !dimension || !store.hasCommunities()) return [];
  const physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  const gone = physical.missingAssets();
  const away = ({ x, y, z }: Vec3) => Math.hypot(x - here.x, y - here.y, z - here.z);
  return physical
    .usableChests()
    .filter(
      ({ groupOnly, key, position }) =>
        groupOnly &&
        key === physicalBlockKey(dimension, position) &&
        usableSettlementChest(store, position) &&
        (!gone.has(key) || verifyWorkstation(ctx, position, "chest")),
    )
    .map((asset) => asset.position)
    .sort((a, b) => away(a) - away(b));
}

/** Two chests side by side open as one, so items could be taken that this citizen has no right to. */
function joinedToAnother(ctx: SkillContext, chest: Vec3, usable: Vec3[]): boolean {
  const name = blockNameAt(ctx, chest);
  if (name !== "chest" && name !== "trapped_chest") return false;
  return [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ].some(([dx, dz]) => {
    const beside = { x: chest.x + dx!, y: chest.y, z: chest.z + dz! };
    return blockNameAt(ctx, beside) === name && !usable.some((cell) => sameBlock(cell, beside));
  });
}

/** The food it last saw most of in its own chests. */
function rememberedFood(chests: OwnPlace[]): string | undefined {
  const knowledge = minecraftKnowledge();
  return chests
    .flatMap(({ contents }) => Object.entries(contents ?? {}))
    .filter(([name, count]) => count > 0 && knowledge.isFood(name))
    .sort(([, a], [, b]) => b - a)[0]?.[0];
}

/**
 * Take items out of the citizen's own recorded chest, or else one of its current group's, the nearest that has any. It reports what was seen to move. `open` authorizes and reserves one chest for as long as it is used.
 */
export async function takeFromOwnChest(
  ctx: SkillContext,
  store: CivilizationStore,
  itemName: string | undefined,
  count: number | undefined,
  open: OpenChest,
): Promise<ActionResult> {
  const knowledge = minecraftKnowledge();
  const places = ownPlaces(ctx, store).filter((place) => place.kind === "chest");
  const named = itemName ? knowledge.normalizeItemName(itemName) : "";
  // With no item named, or only "food", it is food it goes for.
  const item = named && knowledge.getItem(named) ? named : rememberedFood(places);
  if (!item)
    return fail(
      "INVALID_ARGUMENT",
      "No item was named to take out, and you remember no food in your own chest",
      0,
      false,
    );
  const wanted = count ?? knowledge.stackSize(item);
  if (!Number.isSafeInteger(wanted) || wanted <= 0)
    return fail("INVALID_ARGUMENT", "How many to take must be a positive number", 0, false);
  const own = places.map((place) => place.nearest);
  const shared = groupChests(ctx, store);
  const chests: Chest[] = [
    ...own.slice(0, MAX_CHESTS).map((at) => ({ at, whose: "own" as const })),
    ...shared.slice(0, MAX_CHESTS).map((at) => ({ at, whose: "group's" as const })),
  ];
  let result: ActionResult = fail(
    "CONTAINER_NOT_FOUND",
    store.groupBuildingsEnabled()
      ? "You know of no chest here that you may use"
      : "You know of no chest of your own here",
    0,
    true,
  );
  for (const { at: chest, whose } of chests) {
    if (ctx.signal?.aborted) return fail("CANCELLED", "Taking items out cancelled", 0, false);
    const notThere = await walkBackTo(ctx, chest, whose === "own" ? "chest" : "group's chest");
    if (notThere) return notThere;
    if (!verifyWorkstation(ctx, chest, "chest")) {
      // Loaded is not seen: it goes and looks before it says so.
      const walked = await moveTo(ctx, chest, 4);
      if (!walked.success) return walked;
      if (!verifyWorkstation(ctx, chest, "chest")) {
        if (whose === "own") noteGone(ctx, store, "chest");
        else noteGroupChestGone(ctx, store, chest);
        result = fail("CONTAINER_NOT_FOUND", `Your ${whose} chest is no longer there`, 0, true);
        continue;
      }
    }
    let taken = 0;
    result = await open(chest, async (scoped) => {
      const alone = () => !joinedToAnother(ctx, chest, [...own, ...shared]);
      if (!alone())
        return fail("ACCESS_DENIED", `Another chest is joined to your ${whose} chest`, 0, false);
      const guarded: SkillContext = {
        ...scoped,
        authorizeContainer: (cell) => alone() && (scoped.authorizeContainer?.(cell) ?? false),
      };
      return takeStacks(
        guarded,
        { at: chest, whose },
        item,
        wanted,
        (n) => (taken += n),
        (contents) => noteContents(ctx, store, chest, contents),
      );
    });
    // What was seen to move has moved, even if something ended it early: told as done, a choice is not made twice.
    if (taken > 0) return ok({ item, count: taken, collected: taken, whose }, result.durationMs);
    if (result.success || result.code !== "ITEM_NOT_FOUND") return result;
  }
  return result;
}

function noteGroupChestGone(ctx: SkillContext, store: CivilizationStore, chest: Vec3): void {
  const dimension = ctx.bot.game.dimension.replace(/^minecraft:/, "");
  communityPhysicalState(store)
    .forCitizen(ctx.citizenId!)
    .noteMissing(physicalBlockKey(dimension, chest), true);
}

/** One transfer moves at most one stack. */
async function takeStacks(
  ctx: SkillContext,
  chest: Chest,
  item: string,
  wanted: number,
  took: (count: number) => void,
  saw: (contents: Record<string, number>) => void,
): Promise<ActionResult> {
  let left = wanted;
  for (;;) {
    let fits = left;
    while (fits > 0 && !canReceive(ctx, item, fits)) fits -= 1;
    if (fits === 0)
      return fail("INVENTORY_FULL", `You have no room to carry any more ${item}`, 0, true);
    const moved = await withdrawItems(ctx, item, fits, chest.at);
    if (!moved.success) {
      const contents = moved.details?.contents as Record<string, number> | undefined;
      if (contents) saw(contents);
      return contents ? { ...moved, error: holdsInstead(chest, item, contents) } : moved;
    }
    took(moved.data.count);
    saw(moved.data.contents);
    left -= moved.data.count;
    if (left <= 0 || !moved.data.contents[item]) return moved;
  }
}

function holdsInstead({ whose }: Chest, item: string, contents: Record<string, number>): string {
  const held = Object.entries(contents).filter(([, count]) => count > 0);
  const more = held.length - MAX_LISTED;
  const list = held.slice(0, MAX_LISTED).map(([name, count]) => `${name} x${count}`);
  return `Your ${whose} chest holds no ${item}; it holds ${list.join(", ") || "nothing"}${more > 0 ? ` and ${more} more item types` : ""}`;
}
