import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { canReceive, moveTo, withdrawItems, type SkillContext } from "@civ/skills";
import { noteGone, ownPlaces } from "./own-places.js";
import type { CivilizationStore } from "./store.js";
import { walkBackTo } from "./walk-back.js";
import { blockNameAt, sameBlock, verifyWorkstation } from "./workstations.js";

/** Chests looked through for one choice, nearest first. */
const MAX_CHESTS = 3;
const MAX_LISTED = 12;

type OpenChest = (
  chest: Vec3,
  take: (ctx: SkillContext) => Promise<ActionResult>,
) => Promise<ActionResult>;

/** Two chests side by side open as one, so a neighbour's items could be taken out of the citizen's own. */
function joinedToAnother(ctx: SkillContext, chest: Vec3, own: Vec3[]): boolean {
  const name = blockNameAt(ctx, chest);
  if (name !== "chest" && name !== "trapped_chest") return false;
  return [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ].some(([dx, dz]) => {
    const beside = { x: chest.x + dx!, y: chest.y, z: chest.z + dz! };
    return blockNameAt(ctx, beside) === name && !own.some((cell) => sameBlock(cell, beside));
  });
}

/**
 * Take items back out of the citizen's own recorded chest, the nearest that has any. It reports what was seen to move. `open` authorizes and reserves one chest for as long as it is used.
 */
export async function takeFromOwnChest(
  ctx: SkillContext,
  store: CivilizationStore,
  itemName: string | undefined,
  count: number | undefined,
  open: OpenChest,
): Promise<ActionResult> {
  const knowledge = minecraftKnowledge();
  const item = itemName ? knowledge.normalizeItemName(itemName) : "";
  if (!item || !knowledge.getItem(item))
    return fail("INVALID_ARGUMENT", "No item was named to take out", 0, false);
  const wanted = count ?? knowledge.stackSize(item);
  if (!Number.isSafeInteger(wanted) || wanted <= 0)
    return fail("INVALID_ARGUMENT", "How many to take must be a positive number", 0, false);
  const chests = ownPlaces(ctx, store)
    .filter((place) => place.kind === "chest")
    .map((place) => place.nearest);
  let result: ActionResult = fail(
    "CONTAINER_NOT_FOUND",
    "You know of no chest of your own here",
    0,
    true,
  );
  for (const chest of chests.slice(0, MAX_CHESTS)) {
    if (ctx.signal?.aborted) return fail("CANCELLED", "Taking items out cancelled", 0, false);
    const notThere = await walkBackTo(ctx, chest, "chest");
    if (notThere) return notThere;
    if (!verifyWorkstation(ctx, chest, "chest")) {
      // Loaded is not seen: it goes and looks before it says so.
      const walked = await moveTo(ctx, chest, 4);
      if (!walked.success) return walked;
      if (!verifyWorkstation(ctx, chest, "chest")) {
        noteGone(ctx, store, "chest");
        result = fail("CONTAINER_NOT_FOUND", "Your own chest is no longer there", 0, true);
        continue;
      }
    }
    let taken = 0;
    result = await open(chest, async (scoped) => {
      const alone = () => !joinedToAnother(ctx, chest, chests);
      if (!alone())
        return fail("ACCESS_DENIED", "Another chest is joined to your own chest", 0, false);
      const guarded: SkillContext = {
        ...scoped,
        authorizeContainer: (cell) => alone() && (scoped.authorizeContainer?.(cell) ?? false),
      };
      return takeStacks(guarded, chest, item, wanted, (n) => (taken += n));
    });
    // What was seen to move has moved, even if something ended it early: told as done, a choice is not made twice.
    if (taken > 0) return ok({ item, count: taken, collected: taken }, result.durationMs);
    if (result.success || result.code !== "ITEM_NOT_FOUND") return result;
  }
  return result;
}

/** One transfer moves at most one stack. */
async function takeStacks(
  ctx: SkillContext,
  chest: Vec3,
  item: string,
  wanted: number,
  took: (count: number) => void,
): Promise<ActionResult> {
  let left = wanted;
  for (;;) {
    let fits = left;
    while (fits > 0 && !canReceive(ctx, item, fits)) fits -= 1;
    if (fits === 0)
      return fail("INVENTORY_FULL", `You have no room to carry any more ${item}`, 0, true);
    const moved = await withdrawItems(ctx, item, fits, chest);
    if (!moved.success) {
      const contents = moved.details?.contents as Record<string, number> | undefined;
      return contents ? { ...moved, error: holdsInstead(item, contents) } : moved;
    }
    took(moved.data.count);
    left -= moved.data.count;
    if (left <= 0 || !moved.data.contents[item]) return moved;
  }
}

function holdsInstead(item: string, contents: Record<string, number>): string {
  const held = Object.entries(contents).filter(([, count]) => count > 0);
  const more = held.length - MAX_LISTED;
  const list = held.slice(0, MAX_LISTED).map(([name, count]) => `${name} x${count}`);
  return `Your own chest holds no ${item}; it holds ${list.join(", ") || "nothing"}${more > 0 ? ` and ${more} more item types` : ""}`;
}
