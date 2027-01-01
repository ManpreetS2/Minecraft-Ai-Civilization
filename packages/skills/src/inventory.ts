import type { EventEmitter } from "node:events";
import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { navigationBackend } from "@civ/minecraft-adapter";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { findBlock } from "./observe.js";
import {
  canConfirmClicks,
  clearGrid,
  craftByClicks,
  type ClickWindow,
  NoRoomError,
  patienceFor,
  withoutRoom,
  type Patience,
} from "./craft-clicks.js";
import { CITIZEN_DIED, deathsOf, WindowOpenError, WindowSession } from "./window-session.js";
import { lookAtPosition } from "./look.js";
import {
  availableUnreservedCount,
  countItem,
  depositItem,
  equipItem as equipThroughInventory,
  withdrawItem,
} from "./inventory-service.js";

export {
  availableUnreservedCount,
  buildingItems,
  canFitDrop,
  canReceive,
  clearReservations,
  compactInventoryFacts,
  countItem,
  edibleItems,
  findInventoryItem,
  findStacks,
  freeCapacity,
  hasItem,
  heldItem,
  inventorySpace,
  listInventory,
  releaseReservation,
  reserveItems,
  snapshotInventory,
  toolsOwned,
  durabilityFromItem,
  toolDurabilityFacts,
} from "./inventory-service.js";

export function inventoryCount(ctx: SkillContext, name: string): number {
  return countItem(ctx, name);
}

export async function equipItem(
  ctx: SkillContext,
  itemName: string,
  destination: "hand" | "head" | "torso" | "legs" | "feet" | "off-hand" = "hand",
): Promise<ActionResult<{ item: string }>> {
  const result = await equipThroughInventory(ctx, itemName, destination);
  if (!result.success) return result;
  return ok({ item: result.data.item }, result.durationMs);
}

const HARMFUL_FOOD = new Set([
  "pufferfish",
  "poisonous_potato",
  "spider_eye",
  "rotten_flesh",
  "chicken",
  "suspicious_stew",
  "chorus_fruit",
]);

/** Eating takes 1.6 s; a slow server takes longer. */
const EAT_WAIT_MS = 5_000;

export async function eatFood(
  ctx: SkillContext,
): Promise<ActionResult<{ item: string; food: number; consumed: boolean }>> {
  const started = Date.now();
  // Shutdown must not cancel an already running eat action: it is allowed to finish and be drained.
  const knowledge = minecraftKnowledge();
  const hunger = ctx.bot.food ?? 20;
  // Read the live bot inventory directly (no slot snapshot) so a minimal bot still reaches equip during shutdown.
  const edible = ctx.bot.inventory.items().filter((item) => knowledge.isFood(item.name));
  // Food that poisons, sickens or teleports is eaten only when nothing else is held.
  const food = edible.find((item) => !HARMFUL_FOOD.has(item.name)) ?? edible[0];
  if (!food) {
    return fail("NO_FOOD", "No edible item in inventory", Date.now() - started, true);
  }
  if (!knowledge.canEatNow({ hunger }, food.name) && hunger >= 20) {
    return fail("EAT_FAILED", "Hunger is already full", Date.now() - started, true);
  }
  const countHeld = () =>
    ctx.bot.inventory
      .items()
      .filter((item) => item.name === food.name)
      .reduce((sum, item) => sum + item.count, 0);
  const beforeHunger = hunger;
  const beforeCount = countHeld();
  const eaten = () => countHeld() < beforeCount || (ctx.bot.food ?? 0) > beforeHunger;
  // Mineflayer ends consume() at any change to the held item, such as something picked up into the
  // bar, and before the hunger update that follows a real meal: the server's counts decide.
  const answersFromServer = typeof (ctx.bot as Partial<typeof ctx.bot>).on === "function";
  try {
    await ctx.bot.equip(food, "hand");
    const eating = Date.now();
    try {
      await ctx.bot.consume();
    } catch (error) {
      // A slow server can finish the meal after Mineflayer stopped waiting for it.
      if (!answersFromServer || !/timed out/i.test(String(error))) throw error;
    }
    while (answersFromServer && !eaten() && Date.now() - eating < EAT_WAIT_MS) {
      if (ctx.bot.heldItem?.name !== food.name) break;
      await wait(50);
    }
  } catch (error) {
    return fail(
      "EAT_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  const consumed = eaten();
  if (answersFromServer && !consumed) {
    const holding = ctx.bot.heldItem?.name;
    ctx.bot.deactivateItem?.();
    return fail(
      "VERIFY_FAILED",
      holding === food.name
        ? `The server did not count the ${food.name} as eaten`
        : `The ${food.name} was no longer in hand before it was eaten`,
      Date.now() - started,
      true,
      { item: food.name },
    );
  }
  // consume() resolving is this branch's success signal (lifecycle drain tests rely on it); the observed
  // consumption is reported truthfully so callers can distinguish verified eating from an unverified one.
  return ok({ item: food.name, food: ctx.bot.food ?? 0, consumed }, Date.now() - started);
}

/** From this much on, lost health comes back. */
const HEALS_AT = 18;
const MAX_BITES = 12;

/**
 * Eats on until lost health can come back. After one bite a citizen with half a heart put seven porkchops away again.
 * Food that harms is eaten one at a time.
 */
export async function eatUntilFed(ctx: SkillContext): ReturnType<typeof eatFood> {
  const first = await eatFood(ctx);
  let last = first;
  for (let bites = 1; bites < MAX_BITES; bites += 1) {
    if (!last.success || !last.data.consumed || HARMFUL_FOOD.has(last.data.item)) break;
    if (ctx.signal?.aborted || (ctx.bot.food ?? 20) >= HEALS_AT) break;
    const more = ctx.bot.inventory
      .items()
      .some(({ name }) => minecraftKnowledge().isFood(name) && !HARMFUL_FOOD.has(name));
    if (!more) break;
    last = await eatFood(ctx);
  }
  // What was eaten is eaten, whatever became of a later bite.
  return last.success ? last : first;
}

export type ContainerTarget = Vec3;

type MineflayerRecipe = {
  requiresTable?: boolean;
  result?: { id?: number; count?: number };
  inShape?: Array<Array<{ id: number } | null | undefined>>;
  ingredients?: Array<{ id: number; count?: number }>;
  delta?: Array<{ id: number; count: number }>;
};

function recipeApi(bot: SkillContext["bot"]): {
  recipesAll: (
    itemType: number,
    metadata: number | null,
    craftingTable: unknown,
  ) => MineflayerRecipe[];
  recipesFor: (
    itemType: number,
    metadata: number | null,
    minResultCount: number | null,
    craftingTable: unknown,
  ) => MineflayerRecipe[];
  craft: (recipe: MineflayerRecipe, count: number, craftingTable?: unknown) => Promise<void>;
} {
  return bot as unknown as {
    recipesAll: (
      itemType: number,
      metadata: number | null,
      craftingTable: unknown,
    ) => MineflayerRecipe[];
    recipesFor: (
      itemType: number,
      metadata: number | null,
      minResultCount: number | null,
      craftingTable: unknown,
    ) => MineflayerRecipe[];
    craft: (recipe: MineflayerRecipe, count: number, craftingTable?: unknown) => Promise<void>;
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cellItemId(cell: { id: number } | number | null | undefined): number | undefined {
  if (cell == null) return undefined;
  if (typeof cell === "number") return cell >= 0 ? cell : undefined;
  if (typeof cell === "object" && typeof cell.id === "number" && cell.id >= 0) return cell.id;
  return undefined;
}

function recipeIngredientIds(recipe: MineflayerRecipe): Map<number, number> {
  const needed = new Map<number, number>();
  if (Array.isArray(recipe.inShape)) {
    for (const row of recipe.inShape) {
      if (!Array.isArray(row)) continue;
      for (const cell of row) {
        const id = cellItemId(cell);
        if (id === undefined) continue;
        needed.set(id, (needed.get(id) ?? 0) + 1);
      }
    }
  }
  if (Array.isArray(recipe.ingredients)) {
    for (const ingredient of recipe.ingredients) {
      const id = cellItemId(ingredient);
      if (id === undefined) continue;
      needed.set(id, (needed.get(id) ?? 0) + Math.abs(ingredient.count ?? 1));
    }
  }
  if (needed.size === 0 && Array.isArray(recipe.delta)) {
    for (const delta of recipe.delta) {
      if (delta.count < 0)
        needed.set(delta.id, (needed.get(delta.id) ?? 0) + Math.abs(delta.count));
    }
  }
  return needed;
}

function inventoryByName(bot: SkillContext["bot"]): Record<string, number> {
  const bag: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    bag[item.name] = (bag[item.name] ?? 0) + item.count;
  }
  return bag;
}

const PLANK_NAMES = [
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "bamboo_planks",
  "crimson_planks",
  "warped_planks",
] as const;

/**
 * When Mineflayer has not exposed recipes yet (or offline fixtures omit them),
 * synthesize a recipe from `@civ/minecraft-knowledge` using concrete inventory
 * ingredient ids. Does not invent items — craft still requires inventory gain.
 */
export function synthesizeKnowledgeRecipe(
  bot: SkillContext["bot"],
  itemName: string,
): MineflayerRecipe | undefined {
  const knowledge = minecraftKnowledge();
  const name = knowledge.normalizeItemName(itemName) || itemName;
  const bag = inventoryByName(bot);
  const known = knowledge.getRecipe(name, bag);
  if (!known) return undefined;
  const resultMeta = bot.registry.itemsByName[name] ?? knowledge.getItem(name);
  if (!resultMeta || typeof resultMeta.id !== "number") return undefined;

  const ingredients: Array<{ id: number; count: number }> = [];
  for (const [rawName, amount] of Object.entries(known.ingredients)) {
    let remaining = amount;
    if (rawName === "any_planks") {
      for (const plank of PLANK_NAMES) {
        if (remaining <= 0) break;
        const have = bag[plank] ?? 0;
        if (have <= 0) continue;
        const take = Math.min(have, remaining);
        const id = bot.registry.itemsByName[plank]?.id ?? knowledge.getItem(plank)?.id;
        if (typeof id !== "number") continue;
        ingredients.push({ id, count: take });
        remaining -= take;
      }
      if (remaining > 0) return undefined;
      continue;
    }
    const id = bot.registry.itemsByName[rawName]?.id ?? knowledge.getItem(rawName)?.id;
    if (typeof id !== "number") return undefined;
    if ((bag[rawName] ?? 0) < amount) return undefined;
    ingredients.push({ id, count: amount });
  }
  if (ingredients.length === 0) return undefined;
  return {
    requiresTable: Boolean(known.needsTable),
    result: {
      id: resultMeta.id,
      count: known.resultCount ?? (knowledge.getRecipeOutputCount(name) || 1),
    },
    ingredients,
  };
}

function recipeIngredientsOwned(bot: SkillContext["bot"], recipe: MineflayerRecipe): boolean {
  const needed = recipeIngredientIds(recipe);
  if (needed.size === 0) return false;
  const bag = inventoryByName(bot);
  for (const [id, amount] of needed) {
    const name = bot.registry.items[id]?.name;
    if (!name || (bag[name] ?? 0) < amount) return false;
  }
  return true;
}

function scoreOwnedRecipe(bot: SkillContext["bot"], recipe: MineflayerRecipe): number {
  const bag = inventoryByName(bot);
  let score = 0;
  for (const [id, amount] of recipeIngredientIds(recipe)) {
    const name = bot.registry.items[id]?.name ?? "";
    score += Math.min(bag[name] ?? 0, amount);
    if (name.includes("oak_") || name === "stick" || name === "cobblestone") score += 8;
    if (
      name.includes("cherry_") ||
      name.includes("pale_oak_") ||
      name.includes("bamboo_") ||
      name.includes("mangrove_")
    ) {
      score -= 12;
    }
  }
  return score;
}

async function closeCraftWindow(bot: SkillContext["bot"]): Promise<void> {
  const current = bot.currentWindow;
  if (!current) return;
  try {
    await bot.closeWindow(current);
  } catch {
    // already closed
  }
}

type WindowLike = {
  type?: string;
  slots?: Array<{ name: string; count: number } | null>;
  selectedItem?: { name: string; count: number } | null;
  inventoryStart?: number;
};

/**
 * First empty player-inventory slot, numbered as in `win`: a crafting table's window numbers those
 * slots one higher than the player inventory does, and its slot 9 is part of the grid.
 */
export function freeStorageSlot(win: WindowLike): number | undefined {
  const start = win.inventoryStart ?? (win.type === "minecraft:crafting" ? 10 : 9);
  for (let slot = start; slot < start + 36; slot += 1) if (!win.slots?.[slot]) return slot;
  return undefined;
}

const MAX_STUCK_DIAG_LINES = 3;
let stuckDiagLines = 0;

/**
 * #123: after a craft the grid (slots 1..9 of a crafting window, 1..4 of the inventory crafting grid)
 * or the cursor can still hold ingredients. Shift-click them back to the inventory and drop the cursor
 * into a free slot, so the next attempt does not start short. Returns how many stacks were moved.
 */
async function returnCraftLeftovers(
  bot: SkillContext["bot"],
  until: Patience["until"],
): Promise<number> {
  const win = bot.currentWindow as unknown as WindowLike | null;
  if (!win?.slots) return 0;
  const gridEnd = win.type === "minecraft:crafting" ? 9 : 4;
  const stuck: number[] = [];
  for (let slot = 1; slot <= gridEnd; slot += 1) if (win.slots[slot]) stuck.push(slot);
  const cursor = win.selectedItem ?? null;
  if (stuck.length === 0 && !cursor) return 0;
  if (stuckDiagLines < MAX_STUCK_DIAG_LINES) {
    stuckDiagLines += 1;
    const grid = stuck.map(
      (slot) => `${slot}:${win.slots?.[slot]?.name}x${win.slots?.[slot]?.count}`,
    );
    console.log(
      `[diag craft stuck] window=${win.type ?? "?"} grid=[${grid.join(",")}] cursor=${cursor ? `${cursor.name}x${cursor.count}` : "none"}`,
    );
  }
  let moved = 0;
  if (canConfirmClicks(bot)) {
    await clearGrid(bot, win as unknown as ClickWindow, gridEnd === 9 ? 3 : 2, {
      lost: () => false,
      until,
    });
    return stuck.length;
  }
  const click = (
    bot as unknown as {
      clickWindow?: (slot: number, button: number, mode: number) => Promise<void>;
    }
  ).clickWindow;
  if (typeof click !== "function") return 0;
  for (const slot of stuck) {
    try {
      await click.call(bot, slot, 0, 1);
      moved += 1;
    } catch {
      // best effort; closing the window lets the client return the rest
    }
  }
  if (cursor) {
    const free = freeStorageSlot(win);
    if (free !== undefined) {
      try {
        await click.call(bot, free, 0, 0);
        moved += 1;
      } catch {
        // best effort
      }
    }
  }
  return moved;
}

/** Longest we wait on one click in the player inventory (mineflayer itself would wait 20 s). */
const INVENTORY_CLICK_WAIT_MS = 1_200;

function inventoryGrid(bot: SkillContext["bot"]) {
  const win = bot.inventory as unknown as WindowLike;
  return {
    stuck: [1, 2, 3, 4].filter((slot) => win.slots?.[slot]),
    cursor: win.selectedItem ?? null,
  };
}

/**
 * The same clean-up for 2x2 crafts, which use the player inventory and open no window (so
 * `currentWindow` is null and clicks go to window 0). Only grid slots 1..4 are shift-clicked, and the
 * cursor is only put down on main-inventory or hotbar slots; nothing is thrown, so with no room the
 * items stay where they are.
 */
async function returnInventoryLeftovers(
  bot: SkillContext["bot"],
  until: Patience["until"] = () => Infinity,
): Promise<void> {
  if (bot.currentWindow) return;
  const click = (
    bot as unknown as {
      clickWindow?: (slot: number, button: number, mode: number) => Promise<void>;
    }
  ).clickWindow;
  const { stuck, cursor } = inventoryGrid(bot);
  if (typeof click !== "function" || (stuck.length === 0 && !cursor)) return;
  const win = bot.inventory as unknown as WindowLike & {
    slots: Array<{ name: string; count: number; stackSize?: number } | null>;
  };
  if (stuckDiagLines < MAX_STUCK_DIAG_LINES) {
    stuckDiagLines += 1;
    const grid = stuck.map((slot) => `${slot}:${win.slots[slot]?.name}x${win.slots[slot]?.count}`);
    console.log(
      `[diag craft stuck] window=inventory grid=[${grid.join(",")}] cursor=${cursor ? `${cursor.name}x${cursor.count}` : "none"}`,
    );
  }
  if (canConfirmClicks(bot)) {
    await clearGrid(bot, bot.inventory as unknown as ClickWindow, 2, { lost: () => false, until });
    return;
  }
  const press = async (slot: number, mode: number) => {
    try {
      await Promise.race([click.call(bot, slot, 0, mode), wait(INVENTORY_CLICK_WAIT_MS)]);
    } catch {
      // best effort: the sync below restores the server's view
    }
  };
  for (const slot of stuck) await press(slot, 1);
  // Join a matching partial stack first, then use a free slot.
  const storage = Array.from({ length: 36 }, (_, index) => index + 9);
  while (win.selectedItem) {
    const held = win.selectedItem;
    const count = held.count;
    const target =
      storage.find((slot) => {
        const there = win.slots[slot];
        return there?.name === held.name && there.count < (there.stackSize ?? 64);
      }) ?? storage.find((slot) => !win.slots[slot]);
    if (target === undefined) break;
    await press(target, 0);
    if (win.selectedItem && win.selectedItem.count >= count) break;
  }
  await syncInventory(bot);
}

/** How long the server must have sent no further full inventory before the last one is taken as current. */
const INVENTORY_QUIET_MS = 400;
const INVENTORY_QUIET_MAX_MS = 1_500;

/**
 * syncInventory() returns on the first full inventory that arrives, which can be the answer to an
 * earlier click. Wait until no newer one follows.
 */
async function syncInventoryFully(bot: SkillContext["bot"]): Promise<void> {
  const events = bot as unknown as {
    on?: (event: string, listener: () => void) => unknown;
    removeListener?: (event: string, listener: () => void) => unknown;
  };
  let last = Date.now();
  const seen = () => {
    last = Date.now();
  };
  events.on?.("setWindowItems:0", seen);
  try {
    await syncInventory(bot);
    if (!events.on) return;
    const deadline = Date.now() + INVENTORY_QUIET_MAX_MS;
    while (Date.now() - last < INVENTORY_QUIET_MS && Date.now() < deadline) await wait(50);
  } finally {
    events.removeListener?.("setWindowItems:0", seen);
  }
}

/**
 * #114: Mineflayer shows what its clicks should have done. When something is picked up in the middle
 * of a 2x2 craft, a click can land on a slot that is no longer empty, and the server then still holds
 * a log or planks on the cursor or in the grid while the client shows none. Ask what the server
 * really holds before the craft counts as done, and put back what is stuck.
 */
async function settleInventoryCraft(bot: SkillContext["bot"]): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await syncInventoryFully(bot);
    const { stuck, cursor } = inventoryGrid(bot);
    if (stuck.length === 0 && !cursor) return;
    await returnInventoryLeftovers(bot);
  }
}

/** Longest wait for the full inventory a craft starts from. */
const SYNC_ANSWER_MS = 3_000;

/**
 * Sync and wait for the answer. One that arrives in the middle of the craft would put the grid back
 * to what it was before the first click.
 */
async function syncInventoryAnswered(bot: SkillContext["bot"]): Promise<void> {
  // Without a connection there is nobody to answer.
  if (!(bot as Partial<typeof bot>)._client) return syncInventory(bot);
  let answered = false;
  const seen = () => {
    answered = true;
  };
  const events = bot as unknown as EventEmitter;
  events.on("setWindowItems:0", seen);
  try {
    const deadline = Date.now() + SYNC_ANSWER_MS;
    await syncInventory(bot);
    while (!answered && Date.now() < deadline) await wait(20);
  } finally {
    events.removeListener("setWindowItems:0", seen);
  }
}

async function emptyHand(bot: SkillContext["bot"]): Promise<void> {
  const safe = bot.inventory
    .items()
    .find(
      (item) =>
        item.name === "cooked_beef" || item.name === "stick" || item.name.endsWith("_sapling"),
    );
  // With no free slot, unequip() throws the held stack on the ground: keep holding it instead.
  const canEmpty = bot.inventory.emptySlotCount?.() !== 0;
  try {
    if (safe) await bot.equip(safe, "hand");
    else if (canEmpty) await bot.unequip("hand");
  } catch {
    try {
      if (canEmpty) await bot.unequip("hand");
    } catch {
      // already empty
    }
  }
}

function faceTowardBlock(
  bot: SkillContext["bot"],
  block: { position: { x: number; y: number; z: number } },
) {
  const origin = bot.entity?.position;
  if (!origin) return new Vec3Class(0, 1, 0);
  const eye = origin.offset(0, 1.62, 0);
  const center = new Vec3Class(
    block.position.x + 0.5,
    block.position.y + 0.5,
    block.position.z + 0.5,
  );
  const dx = center.x - eye.x;
  const dy = center.y - eye.y;
  const dz = center.z - eye.z;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const az = Math.abs(dz);
  if (ax >= ay && ax >= az) return new Vec3Class(dx > 0 ? -1 : 1, 0, 0);
  if (ay >= ax && ay >= az) return new Vec3Class(0, dy > 0 ? -1 : 1, 0);
  return new Vec3Class(0, 0, dz > 0 ? -1 : 1);
}

async function withDelayedActivate<T>(bot: SkillContext["bot"], fn: () => Promise<T>): Promise<T> {
  const original = bot.activateBlock.bind(bot);
  bot.activateBlock = async (block, direction, cursorPos) => {
    await wait(80);
    const face = direction ?? faceTowardBlock(bot, block);
    return original(block, face, cursorPos);
  };
  try {
    return await fn();
  } finally {
    bot.activateBlock = original;
  }
}

const CRAFT_TIMED_OUT = "craft timed out waiting for the crafting window";

/** Run one craft and return only when nothing of it is still clicking. */
async function runCraft(
  ctx: SkillContext,
  recipe: MineflayerRecipe,
  crafts: number,
  table: NonNullable<ReturnType<SkillContext["bot"]["blockAt"]>> | undefined,
  until: Patience["until"],
): Promise<void> {
  const bot = ctx.bot;
  if (!canConfirmClicks(bot))
    return Promise.race([
      recipeApi(bot).craft(recipe, crafts, table),
      wait(6_000).then(() => Promise.reject(new Error(CRAFT_TIMED_OUT))),
    ]);
  const deaths = deathsOf(bot);
  const died = () => deathsOf(bot) !== deaths;
  const cancelled = () => {
    if (died()) return CITIZEN_DIED;
    return ctx.signal?.aborted ? "stopped while crafting" : undefined;
  };
  if (!table) {
    // Equipping just before leaves answers on their way: none may be taken for that to a craft click.
    await syncInventoryFully(bot);
    const own = bot.inventory as unknown as ClickWindow;
    const patience = { lost: died, until };
    try {
      return await craftByClicks(bot, own, 2, recipe, crafts, cancelled, patience);
    } catch (error) {
      if (!died()) await clearGrid(bot, own, 2, patience);
      if (died()) throw new WindowOpenError(CITIZEN_DIED, false);
      const stuck = withoutRoom(own, 2);
      if (stuck)
        throw new NoRoomError(`no room for ${stuck}, which stays in the crafting grid for now`);
      throw error;
    }
  }
  const session = await WindowSession.open(ctx, "crafting table", () => bot.openBlock(table));
  const lost = () => session.lost("crafting table");
  const stop = () => lost()?.message ?? cancelled();
  const window = session.window as unknown as ClickWindow;
  const patience = { lost: () => lost() !== undefined, until };
  try {
    await craftByClicks(bot, window, 3, recipe, crafts, stop, patience);
  } catch (error) {
    if (!lost()) await clearGrid(bot, window, 3, patience);
    const reason = lost();
    if (reason) throw reason;
    // Closing the table drops what does not fit.
    const fallen = withoutRoom(window, 3);
    if (fallen) throw new NoRoomError(`no room for ${fallen}, which fell to the ground`);
    throw error;
  } finally {
    await session.finish();
  }
}

/** Longest we wait for the server to deliver a crafted item before reporting failure. */
export const CRAFT_RESULT_WAIT_MS = 2_000;

/** Poll until `name` rises above `before`, up to `timeoutMs`; returns the gain (0 if none). */
async function waitForItemGain(
  ctx: SkillContext,
  name: string,
  before: number,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gain = countItem(ctx, name) - before;
    if (gain > 0) return gain;
    if (Date.now() >= deadline || ctx.signal?.aborted) return 0;
    await wait(100);
  }
}

function inventorySnapshot(ctx: SkillContext): Record<string, number> {
  const bag: Record<string, number> = {};
  for (const held of ctx.bot.inventory.items()) bag[held.name] = (bag[held.name] ?? 0) + held.count;
  return bag;
}

function sumMatching(bag: Record<string, number>, suffix: string): number {
  return Object.entries(bag).reduce((s, [n, c]) => (n.endsWith(suffix) ? s + c : s), 0);
}

function compactBag(bag: Record<string, number>): string {
  return (
    Object.entries(bag)
      .map(([n, c]) => `${n}:${c}`)
      .join(",") || "empty"
  );
}

/** Log-only (#120): one line per recipe attempt; never changes crafting behaviour. */
function logCraftDiagnostics(
  ctx: SkillContext,
  info: {
    item: string;
    requested: number;
    before: number;
    after600: number;
    afterSync: number | undefined;
    afterWait: number;
    ingredients: string[];
    invBefore: Record<string, number>;
  },
): void {
  try {
    const invAfter = inventorySnapshot(ctx);
    const held = info.ingredients.map((n) => `${n}:${invAfter[n] ?? 0}`).join(",");
    console.log(
      `[diag craft] item=${info.item} requested=${info.requested} before=${info.before} t600=${info.after600} sync=${info.afterSync ?? "-"} t2s=${info.afterWait} ingredients=[${held}] logs=${sumMatching(invAfter, "_log")} planks=${sumMatching(invAfter, "_planks")}`,
    );
    const logsUsedUp =
      info.item.endsWith("_planks") &&
      sumMatching(info.invBefore, "_log") > sumMatching(invAfter, "_log") &&
      sumMatching(invAfter, "_planks") <= sumMatching(info.invBefore, "_planks");
    if (logsUsedUp) {
      console.log(
        `[diag craft logs-used-up] inv_before={${compactBag(info.invBefore)}} inv_after={${compactBag(invAfter)}}`,
      );
    }
  } catch {
    // diagnostics must never affect crafting
  }
}

async function syncInventory(bot: SkillContext["bot"]): Promise<void> {
  const window = bot.currentWindow ?? bot.inventory;
  const sync = (bot as unknown as { _syncWindow?: (window: unknown) => Promise<void> })._syncWindow;
  if (typeof sync !== "function") return;
  try {
    await Promise.race([sync.call(bot, window), wait(1500)]);
  } catch {
    // 1.21.11 may not answer a dummy click; inventory packets still apply
  }
}

function ingredientsTaken(
  ctx: SkillContext,
  recipe: MineflayerRecipe,
  before: Record<string, number>,
): boolean {
  return [...recipeIngredientIds(recipe).keys()].some((id) => {
    const name = ctx.bot.registry.items[id]?.name;
    return Boolean(name && countItem(ctx, name) < (before[name] ?? 0));
  });
}

/**
 * Whether the crafted item has somewhere to go. With no room, Mineflayer uses up the ingredients
 * and throws the result on the ground.
 */
function hasRoomForResult(
  bot: SkillContext["bot"],
  name: string,
  produced: number,
  needed: Map<number, number>,
): boolean {
  if (typeof bot.inventory.emptySlotCount !== "function") return true;
  if (bot.inventory.emptySlotCount() > 0) return true;
  const stacks = [...bot.inventory.items()].sort((a, b) => a.slot - b.slot);
  const stackSize = bot.registry.itemsByName[name]?.stackSize ?? 64;
  const spare = stacks
    .filter((held) => held.name === name)
    .reduce((sum, held) => sum + stackSize - held.count, 0);
  if (spare >= produced) return true;
  // Mineflayer takes an ingredient from its first stack, and stores each result before the next
  // craft, so the first craft alone has to use that stack up to free a slot.
  return [...needed].some(([id, amount]) => {
    const first = stacks.find((held) => held.type === id);
    return Boolean(first && first.count <= amount);
  });
}

export async function craftItem(
  ctx: SkillContext,
  itemName: string,
  count = 1,
  table?: ContainerTarget,
): Promise<ActionResult<{ item: string; count: number; note?: string }>> {
  const started = Date.now();
  const bot = ctx.bot;
  if (ctx.signal?.aborted) {
    return fail("CANCELLED", "Crafting cancelled for this citizen", 0, false, {
      item: itemName,
      inventoryPreserved: true,
      workComplete: false,
    });
  }
  const api = recipeApi(bot);
  const knowledge = minecraftKnowledge();
  const name = knowledge.normalizeItemName(itemName) || itemName;
  const item = bot.registry.itemsByName[name] ?? knowledge.getItem(name);
  if (!item) {
    return fail("UNKNOWN_ITEM", `Unknown item ${itemName}`, Date.now() - started, false, {
      item: name,
    });
  }

  // Take back anything an earlier 2x2 craft left behind, before counting what we hold. Syncing first
  // shows what the server still has there, so old leftovers can't later pass for a new result.
  if (!bot.currentWindow) {
    await syncInventoryAnswered(bot);
    await returnInventoryLeftovers(bot);
  }

  const bag: Record<string, number> = {};
  for (const held of bot.inventory.items()) bag[held.name] = (bag[held.name] ?? 0) + held.count;

  const knownRecipes = knowledge.getRecipes(name);
  const existing = api.recipesAll(item.id, null, true);
  if (existing.length === 0 && knownRecipes.length === 0) {
    return fail(
      "UNKNOWN_RECIPE",
      `${name} has no crafting recipe in Minecraft ${knowledge.version}`,
      Date.now() - started,
      false,
      { item: name },
    );
  }

  const needsTable =
    existing.some((recipe) => recipe.requiresTable) ||
    knownRecipes.some((recipe) => recipe.needsTable) ||
    knowledge.requiredWorkstation(name) === "crafting_table";

  let craftingTable = table
    ? bot.blockAt(new Vec3Class(Math.floor(table.x), Math.floor(table.y), Math.floor(table.z)))
    : null;
  if (craftingTable && craftingTable.name !== "crafting_table") craftingTable = null;

  if (needsTable && (!craftingTable || craftingTable.name !== "crafting_table")) {
    let found = await findBlock(ctx, ["crafting_table"], 24);
    const allowed = ctx.authorizeCraftingTable;
    // Someone else's table may be nearer than one this citizen may use.
    if (found.success && allowed && !allowed(found.data.position)) {
      const own = await findBlock(ctx, ["crafting_table"], 24, (position) => !allowed(position));
      if (own.success) found = own;
    }
    if (!found.success) {
      return fail(
        "NEED_WORKSTATION",
        `Couldn't craft ${name.replaceAll("_", " ")} because no crafting table is reachable.`,
        Date.now() - started,
        true,
        { item: name },
      );
    }
    if (ctx.authorizeCraftingTable && !ctx.authorizeCraftingTable(found.data.position)) {
      return fail(
        "ACCESS_DENIED",
        "Crafting table is not authorized",
        Date.now() - started,
        false,
        { item: name },
      );
    }
    const move = await navigationBackend().navigateToInteractWithBlock(bot, found.data.position, {
      timeoutMs: ctx.timeoutMs ?? 18_000,
      signal: ctx.signal,
    });
    if (!move.success) return move;
    craftingTable = bot.blockAt(
      new Vec3Class(
        Math.floor(found.data.position.x),
        Math.floor(found.data.position.y),
        Math.floor(found.data.position.z),
      ),
    );
    if (!craftingTable || craftingTable.name !== "crafting_table") {
      craftingTable = bot.findBlock({
        matching: bot.registry.blocksByName.crafting_table?.id ?? -1,
        maxDistance: 6,
      });
    }
    if (!craftingTable || craftingTable.name !== "crafting_table") {
      return fail("TARGET_GONE", "Crafting table vanished", Date.now() - started, true, {
        item: name,
      });
    }
  }

  const stations = craftingTable ? ["crafting_table"] : [];
  const analysis = knowledge.analyzeObtain(name, bag, stations, count);
  if (analysis.next?.kind === "gather") {
    const missing = Object.entries(analysis.missingIngredients)[0];
    return fail(
      "MISSING_INGREDIENT",
      `Need ${missing?.[1] ?? analysis.next.count} ${(missing?.[0] ?? analysis.next.item).replaceAll("_", " ")} to craft ${name.replaceAll("_", " ")}.`,
      Date.now() - started,
      true,
      {
        item: name,
        missing: missing?.[0] ?? analysis.next.item,
        missingCount: missing?.[1] ?? analysis.next.count,
        next: analysis.next.item,
        nextTask: analysis.next.item.endsWith("_log") ? "gather_wood" : "mine_stone",
        nextAction: "mineBlock",
      },
    );
  }
  if (analysis.next?.kind === "craft" && analysis.next.item !== name) {
    return fail(
      "PREREQUISITE_MISSING",
      `Need to craft ${analysis.next.item.replaceAll("_", " ")} before ${name.replaceAll("_", " ")}.`,
      Date.now() - started,
      true,
      { item: name, next: analysis.next.item, nextKind: "craft" },
    );
  }
  if (analysis.next?.kind === "ensure_table" || (needsTable && !craftingTable)) {
    return fail(
      "NEED_WORKSTATION",
      `Couldn't craft ${name.replaceAll("_", " ")} because no crafting table is reachable.`,
      Date.now() - started,
      true,
      { item: name },
    );
  }

  const tableContext = needsTable ? craftingTable : null;
  let craftable = api.recipesFor(item.id, null, Math.max(1, count), tableContext);
  if (craftable.length === 0) {
    // Knowledge fallback: Mineflayer recipe list can be empty while the 1.21 recipe is known
    // and ingredients are already held. Still requires a later inventory increase to succeed.
    const synthesized = synthesizeKnowledgeRecipe(bot, name);
    if (synthesized && (!needsTable || craftingTable)) {
      craftable = [synthesized];
    }
  }
  if (craftable.length === 0) {
    const firstMissing = Object.entries(analysis.missingIngredients)[0];
    if (firstMissing) {
      return fail(
        "MISSING_INGREDIENT",
        `Need ${firstMissing[1]} ${firstMissing[0].replaceAll("_", " ")} to craft ${name.replaceAll("_", " ")}.`,
        Date.now() - started,
        true,
        {
          item: name,
          missing: firstMissing[0],
          missingCount: firstMissing[1],
          next: firstMissing[0],
        },
      );
    }
    if (needsTable && !craftingTable) {
      return fail("NEED_WORKSTATION", "Need a crafting table nearby", Date.now() - started, true, {
        item: name,
      });
    }
    return fail(
      "CRAFT_FAILED",
      `Recipe for ${name.replaceAll("_", " ")} exists but is not craftable with the current inventory and table.`,
      Date.now() - started,
      true,
      { item: name },
    );
  }

  await closeCraftWindow(bot);
  if (!tableContext) {
    await returnInventoryLeftovers(bot);
    const left = inventoryGrid(bot);
    // Clicking a recipe onto an occupied grid or cursor would mix or throw items.
    if (left.stuck.length > 0 || left.cursor) {
      return fail(
        "CRAFT_FAILED",
        `Couldn't craft ${name.replaceAll("_", " ")}: the crafting grid still holds items and the inventory has no room for them.`,
        Date.now() - started,
        true,
        { item: name },
      );
    }
  }
  await emptyHand(bot);
  if (tableContext) {
    await lookAtPosition(ctx, {
      x: tableContext.position.x,
      y: tableContext.position.y,
      z: tableContext.position.z,
    });
  }

  const owned = craftable
    .filter((recipe) => recipeIngredientsOwned(bot, recipe))
    .sort((a, b) => scoreOwnedRecipe(bot, b) - scoreOwnedRecipe(bot, a));
  if (owned.length === 0) {
    const firstMissing = Object.entries(analysis.missingIngredients)[0];
    return fail(
      "MISSING_INGREDIENT",
      firstMissing
        ? `Need ${firstMissing[1]} ${firstMissing[0].replaceAll("_", " ")} to craft ${name.replaceAll("_", " ")}.`
        : `Recipe for ${name.replaceAll("_", " ")} exists but none of the ingredient variants are in inventory.`,
      Date.now() - started,
      true,
      { item: name, missing: firstMissing?.[0], missingCount: firstMissing?.[1] },
    );
  }
  const pool = owned.slice(0, 6);
  let lastError = "no recipe attempted";
  let attempted = false;
  const until = patienceFor(ctx.signal);
  for (const recipe of pool) {
    if (ctx.signal?.aborted) {
      return fail("CANCELLED", "Crafting cancelled for this citizen", Date.now() - started, false, {
        item: name,
        inventoryPreserved: true,
        workComplete: false,
      });
    }
    const resultCount = Math.max(
      1,
      recipe.result?.count ?? (knowledge.getRecipeOutputCount(name) || 1),
    );
    const crafts = Math.max(1, Math.ceil(count / resultCount));
    for (const [id, amount] of recipeIngredientIds(recipe)) {
      const ingredientName = bot.registry.items[id]?.name;
      if (!ingredientName) continue;
      const need = amount * crafts;
      if (availableUnreservedCount(ctx, ingredientName) < need) {
        return fail(
          "ITEM_RESERVED",
          `${ingredientName.replaceAll("_", " ")} is reserved and cannot be used to craft ${name.replaceAll("_", " ")}.`,
          Date.now() - started,
          true,
          { item: name, missing: ingredientName, missingCount: need },
        );
      }
    }
    // Another variant may use up a stack and so make room.
    if (!hasRoomForResult(bot, name, crafts * resultCount, recipeIngredientIds(recipe))) continue;
    if (
      tableContext &&
      ctx.authorizeCraftingTable &&
      !ctx.authorizeCraftingTable(tableContext.position)
    ) {
      return fail(
        "ACCESS_DENIED",
        "Crafting table authorization changed",
        Date.now() - started,
        false,
        { item: name },
      );
    }
    attempted = true;
    const beforeNow = countItem(ctx, name);
    const invBefore = inventorySnapshot(ctx);
    try {
      await withDelayedActivate(bot, () =>
        runCraft(ctx, recipe, crafts, tableContext ?? undefined, until),
      );
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await returnCraftLeftovers(bot, until);
      await closeCraftWindow(bot);
      await syncInventory(bot);
      if (!tableContext) await returnInventoryLeftovers(bot, until);
      await wait(250);
      const gained = countItem(ctx, name) - beforeNow;
      const noRoom = error instanceof NoRoomError ? { note: lastError } : {};
      if (gained > 0) return ok({ item: name, count: gained, ...noRoom }, Date.now() - started);
      if (error instanceof NoRoomError)
        return fail(
          "INVENTORY_FULL",
          `Couldn't craft ${name.replaceAll("_", " ")}: ${lastError}`,
          Date.now() - started,
          true,
          { item: name },
        );
      if (
        error instanceof WindowOpenError &&
        (error.message === CITIZEN_DIED || !ingredientsTaken(ctx, recipe, invBefore))
      )
        return fail(
          error.cancelled ? "CANCELLED" : "CRAFT_FAILED",
          `Couldn't craft ${name.replaceAll("_", " ")}: ${lastError}`,
          Date.now() - started,
          !error.cancelled,
          { item: name, inventoryPreserved: true, workComplete: false },
        );
      // Another variant is only safe when this one is known to have done nothing: a craft that
      // timed out may still run, and missing ingredients mean the result may still arrive (#114).
      if (ingredientsTaken(ctx, recipe, invBefore)) {
        const late = await waitForItemGain(ctx, name, beforeNow, CRAFT_RESULT_WAIT_MS);
        if (late > 0) return ok({ item: name, count: late }, Date.now() - started);
        break;
      }
      if (lastError.includes("timed out")) break;
      continue;
    }
    await returnCraftLeftovers(bot, until);
    await closeCraftWindow(bot);
    if (!tableContext) await settleInventoryCraft(bot);
    // The server's inventory update can arrive late: wait for it (bounded) before calling the
    // craft a failure, instead of reading the count once and giving up.
    let gainedNow = await waitForItemGain(ctx, name, beforeNow, 600);
    const after600 = countItem(ctx, name);
    let afterSync: number | undefined;
    if (gainedNow <= 0) {
      await syncInventory(bot);
      // The server's view arrives with the sync: only now may the grid show what stayed in it.
      if (!tableContext) await returnInventoryLeftovers(bot);
      afterSync = countItem(ctx, name);
      gainedNow = await waitForItemGain(ctx, name, beforeNow, CRAFT_RESULT_WAIT_MS);
    }
    logCraftDiagnostics(ctx, {
      item: name,
      requested: count,
      before: beforeNow,
      after600,
      afterSync,
      afterWait: countItem(ctx, name),
      ingredients: [...recipeIngredientIds(recipe).keys()].map(
        (id) => bot.registry.items[id]?.name ?? String(id),
      ),
      invBefore,
    });
    if (gainedNow > 0) return ok({ item: name, count: gainedNow }, Date.now() - started);
    lastError = "inventory did not increase";
    const used = [...recipeIngredientIds(recipe).keys()].map(
      (id) => bot.registry.items[id]?.name ?? String(id),
    );
    console.warn(`craft ${name} recipe ${used.join("+")} did not increase inventory`);
    // craft() reported success, so the result may only be late: crafting again could make two.
    break;
  }
  if (!attempted) {
    return fail(
      "INVENTORY_FULL",
      `No room in the inventory for ${name.replaceAll("_", " ")}; store or drop something first.`,
      Date.now() - started,
      true,
      { item: name, inventoryPreserved: true },
    );
  }
  return fail(
    "VERIFY_FAILED",
    `Crafted ${name.replaceAll("_", " ")} but inventory count did not increase (${lastError})`,
    Date.now() - started,
    true,
    { item: name },
  );
}

export async function depositItems(
  ctx: SkillContext,
  itemName?: string,
  container?: ContainerTarget,
  /** How many of the named item; all of it by default. */
  count?: number,
): Promise<ActionResult<{ deposited: number; contents: Record<string, number>; position: Vec3 }>> {
  const started = Date.now();
  const amounts = itemName
    ? new Map([[itemName, count]])
    : new Map<string, number | undefined>(spareItems(ctx.bot.inventory.items()));
  if (amounts.size === 0) {
    return fail(
      "ITEM_NOT_FOUND",
      "Nothing to put away but what you keep on you: tools, armor, a bed and some food. Any of it can be named",
      Date.now() - started,
      true,
    );
  }
  let deposited = 0;
  let position: Vec3 | undefined;
  let contents: Record<string, number> = {};
  for (const [name, amount] of amounts) {
    const result = await depositItem(ctx, name, amount, container ?? position);
    if (!result.success) {
      if (deposited === 0) return result;
      break;
    }
    deposited += result.data.deposited;
    position = result.data.position;
    contents = result.data.contents;
  }
  if (deposited === 0 || !position) {
    return fail("DEPOSIT_FAILED", "No items moved into container", Date.now() - started, true);
  }
  return ok({ deposited, contents, position }, Date.now() - started);
}

export async function withdrawItems(
  ctx: SkillContext,
  itemName: string,
  count = 1,
  container?: ContainerTarget,
): Promise<ActionResult<{ item: string; count: number; contents: Record<string, number> }>> {
  const result = await withdrawItem(ctx, itemName, count, container);
  if (!result.success) return result;
  return ok(
    {
      item: result.data.item,
      count: result.data.count,
      contents: result.data.contents,
    },
    result.durationMs,
  );
}

const KEPT_ON_BODY =
  /(^|_)(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots|bed|shield|bow|crafting_table)$/;
/** Two or three meals. One that put all its food away was starving 35 blocks from it a few minutes later. */
const KEPT_FOOD = 8;

/** What a deposit of everything puts away, and how much of it: not the tools, nor some food. */
export function spareItems(items: readonly { name: string; count: number }[]): Map<string, number> {
  const knowledge = minecraftKnowledge();
  const spare = new Map<string, number>();
  let food = KEPT_FOOD;
  for (const { name, count } of items) {
    if (KEPT_ON_BODY.test(name)) continue;
    const kept = knowledge.isFood(name) ? Math.min(food, count) : 0;
    food -= kept;
    if (count > kept) spare.set(name, (spare.get(name) ?? 0) + count - kept);
  }
  return spare;
}
