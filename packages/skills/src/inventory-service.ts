import {
  classifyIncompleteTransfer,
  compactCarriedFacts,
  computeFreeCapacity,
  confirmDrop,
  confirmTransfer,
  countEmptyStorageSlots,
  countsFromStacks,
  createEvent,
  fail,
  ok,
  storageSlotRange,
  type ActionResult,
  type CompactCarriedFacts,
  type DropPurpose,
  type EquipmentSnapshot,
  type InventorySnapshot,
  type InventoryStackSnapshot,
  type TransferFailureCause,
  type Vec3,
} from "@civ/shared";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { navigationBackend } from "@civ/minecraft-adapter";
import { Vec3 as Vec3Class } from "vec3";
import type { Bot } from "mineflayer";
import type { SkillContext } from "./context.js";
import { ItemReservationBook } from "./inventory-reservations.js";
import { expectedDropItems } from "./drop-mapping.js";
import { floorCell } from "./fish.js";
import { botWorldGetter, inWater } from "./gather.js";
import { lookAtPosition } from "./look.js";
import { moveTo } from "./movement.js";
import { findBlock } from "./observe.js";
import { WindowOpenError, WindowSession } from "./window-session.js";

export type EquipDestination = "hand" | "head" | "torso" | "legs" | "feet" | "off-hand";
export type ContainerTarget = Vec3;

type PrismarineItem = {
  name: string;
  type: number;
  count: number;
  slot?: number;
  stackSize?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  nbt?: unknown;
  components?: unknown;
  metadata?: number;
};

const books = new WeakMap<object, ItemReservationBook>();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function reservationsFor(ctx: SkillContext): ItemReservationBook {
  if (ctx.reservations) return ctx.reservations;
  const key = ctx.bot;
  let book = books.get(key);
  if (!book) {
    book = new ItemReservationBook();
    books.set(key, book);
  }
  return book;
}

export function reserveItems(
  ctx: SkillContext,
  reservationId: string,
  itemName: string,
  count: number,
  purpose = "task",
): InventoryHoldView {
  const knowledge = minecraftKnowledge();
  const name = knowledge.normalizeItemName(itemName) || itemName;
  const hold = reservationsFor(ctx).reserve({
    reservationId,
    item: name,
    count,
    purpose,
    ownerId: ctx.citizenId,
  });
  ctx.events?.emit(
    createEvent(
      "ResourceReserved",
      { reservationId: hold.id, item: name, count, purpose },
      ctx.citizenId,
    ),
  );
  return hold;
}

export function releaseReservation(ctx: SkillContext, reservationId: string): boolean {
  const released = reservationsFor(ctx).release(reservationId);
  if (released) {
    ctx.events?.emit(createEvent("ResourceReleased", { reservationId }, ctx.citizenId));
  }
  return released;
}

export function clearReservations(ctx: SkillContext): void {
  reservationsFor(ctx).clear();
}

type InventoryHoldView = {
  id: string;
  item: string;
  count: number;
  purpose: string;
  ownerId?: string;
};

function normalizeName(name: string): string {
  return minecraftKnowledge().normalizeItemName(name) || name;
}

function stackSizeFor(name: string, item?: PrismarineItem): number {
  if (typeof item?.stackSize === "number" && item.stackSize > 0) return item.stackSize;
  return minecraftKnowledge().stackSize(name);
}

function toStack(item: PrismarineItem, fallbackSlot = -1): InventoryStackSnapshot {
  const name = item.name;
  const stack: InventoryStackSnapshot = {
    name,
    count: item.count,
    slot: typeof item.slot === "number" ? item.slot : fallbackSlot,
    stackSize: stackSizeFor(name, item),
  };
  if (typeof item.durabilityUsed === "number") {
    stack.durability = Math.max(0, (item.maxDurability ?? 0) - item.durabilityUsed);
    stack.maxDurability = item.maxDurability;
  }
  if (item.nbt !== undefined) stack.nbt = item.nbt;
  if (item.components !== undefined) stack.components = item.components;
  return stack;
}

function storageItems(bot: Bot): PrismarineItem[] {
  const inv = bot.inventory;
  const range = storageSlotRange(inv);
  const items: PrismarineItem[] = [];
  for (let slot = range.start; slot <= range.end; slot += 1) {
    const item = inv.slots[slot] as PrismarineItem | null;
    if (item?.name) items.push({ ...item, slot });
  }
  return items;
}

function equipmentSlot(bot: Bot, destination: EquipDestination): number | undefined {
  const getter = (bot as unknown as { getEquipmentDestSlot?: (dest: string) => number })
    .getEquipmentDestSlot;
  if (typeof getter !== "function") return undefined;
  try {
    return getter.call(bot, destination);
  } catch {
    return undefined;
  }
}

function slotStack(bot: Bot, slot: number | undefined): InventoryStackSnapshot | undefined {
  if (slot === undefined || slot < 0) return undefined;
  const item = bot.inventory.slots[slot] as PrismarineItem | null;
  if (!item?.name) return undefined;
  return toStack(item, slot);
}

export function snapshotInventory(ctx: SkillContext): InventorySnapshot {
  const bot = ctx.bot;
  const stacks = storageItems(bot).map((item) => toStack(item, item.slot ?? -1));
  const range = storageSlotRange(bot.inventory);
  const equipment: EquipmentSnapshot = {
    head: slotStack(bot, equipmentSlot(bot, "head")),
    torso: slotStack(bot, equipmentSlot(bot, "torso")),
    legs: slotStack(bot, equipmentSlot(bot, "legs")),
    feet: slotStack(bot, equipmentSlot(bot, "feet")),
    offHand: slotStack(bot, equipmentSlot(bot, "off-hand")),
  };
  const held = bot.heldItem as PrismarineItem | null;
  return {
    stacks,
    counts: countsFromStacks(stacks),
    heldItem: held?.name ? toStack(held, equipmentSlot(bot, "hand") ?? -1) : undefined,
    quickBarSlot: bot.quickBarSlot,
    equipment,
    freeSlots: countEmptyStorageSlots({ slots: bot.inventory.slots, range }),
    reservations: reservationsFor(ctx)
      .list()
      .map((hold) => ({
        id: hold.id,
        item: hold.item,
        count: hold.count,
        purpose: hold.purpose,
        ownerId: hold.ownerId,
      })),
  };
}

export function countItem(ctx: SkillContext, name: string): number {
  const n = normalizeName(name);
  return snapshotInventory(ctx).counts[n] ?? 0;
}

export function findStacks(ctx: SkillContext, name: string): InventoryStackSnapshot[] {
  const n = normalizeName(name);
  return snapshotInventory(ctx).stacks.filter((stack) => stack.name === n);
}

export function heldItem(ctx: SkillContext): InventoryStackSnapshot | undefined {
  return snapshotInventory(ctx).heldItem;
}

export function freeCapacity(ctx: SkillContext, itemName: string): number {
  const n = normalizeName(itemName);
  const bot = ctx.bot;
  const range = storageSlotRange(bot.inventory);
  return computeFreeCapacity({
    slots: bot.inventory.slots as Array<{
      name?: string;
      count?: number;
      stackSize?: number;
    } | null>,
    range,
    itemName: n,
    stackSize: stackSizeFor(n),
  });
}

export function canReceive(ctx: SkillContext, itemName: string, count: number): boolean {
  return freeCapacity(ctx, itemName) >= count;
}

export function inventorySpace(ctx: SkillContext): number {
  return snapshotInventory(ctx).freeSlots;
}

export function availableUnreservedCount(ctx: SkillContext, itemName: string): number {
  const n = normalizeName(itemName);
  return Math.max(0, countItem(ctx, n) - reservationsFor(ctx).reservedOf(n));
}

export function hasItem(ctx: SkillContext, name: string, count = 1): boolean {
  return countItem(ctx, name) >= count;
}

export function listInventory(ctx: SkillContext): Array<{ name: string; count: number }> {
  return Object.entries(snapshotInventory(ctx).counts).map(([name, count]) => ({ name, count }));
}

export function canFitDrop(ctx: SkillContext, names: string[]): boolean {
  if (inventorySpace(ctx) > 0) return true;
  // `names` may be block names ("stone", "coal_ore"); room is judged against the items they actually drop.
  return [...expectedDropItems(names)].some((item) => freeCapacity(ctx, item) > 0);
}

export function compactInventoryFacts(ctx: SkillContext): CompactCarriedFacts {
  const knowledge = minecraftKnowledge();
  const snapshot = snapshotInventory(ctx);
  return compactCarriedFacts({
    snapshot,
    isFood: (name) => knowledge.isFood(name),
    isTool: (name) => knowledge.isTool(name),
    freeCapacity: {
      oak_log: freeCapacity(ctx, "oak_log"),
      cobblestone: freeCapacity(ctx, "cobblestone"),
    },
  });
}

async function syncInventory(bot: Bot): Promise<void> {
  const window = bot.currentWindow ?? bot.inventory;
  const sync = (bot as unknown as { _syncWindow?: (window: unknown) => Promise<void> })._syncWindow;
  if (typeof sync !== "function") return;
  try {
    await Promise.race([sync.call(bot, window), wait(800)]);
  } catch {
    // 1.21.11 may not answer a dummy click
  }
}
async function waitForCount(
  ctx: SkillContext,
  name: string,
  predicate: (count: number) => boolean,
  timeoutMs = 2_500,
  signal?: AbortSignal,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let current = countItem(ctx, name);
  while (Date.now() < deadline) {
    if (predicate(current) || signal?.aborted) return current;
    await wait(80);
    current = countItem(ctx, name);
  }
  return current;
}

function assertUnreserved(
  ctx: SkillContext,
  name: string,
  count: number,
): ActionResult<never> | undefined {
  const available = availableUnreservedCount(ctx, name);
  if (available < count) {
    return fail(
      available === 0 && countItem(ctx, name) >= count ? "ITEM_RESERVED" : "ITEM_NOT_FOUND",
      available === 0 && countItem(ctx, name) >= count
        ? `${name} is reserved for another task`
        : `Need ${count} unreserved ${name}, have ${available}`,
      0,
      true,
      {
        item: name,
        requested: count,
        available,
        reserved: reservationsFor(ctx).reservedOf(normalizeName(name)),
      },
    );
  }
  return undefined;
}

export async function equipItem(
  ctx: SkillContext,
  itemName: string,
  destination: EquipDestination = "hand",
): Promise<ActionResult<{ item: string; destination: EquipDestination }>> {
  const started = Date.now();
  const name = normalizeName(itemName);
  const item = ctx.bot.inventory.items().find((entry) => entry.name === name);
  if (!item) {
    return fail("ITEM_NOT_FOUND", `No ${name} in inventory`, Date.now() - started, true);
  }
  try {
    await ctx.bot.equip(item, destination);
  } catch (error) {
    return fail(
      "EQUIP_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  if (destination === "hand") {
    const held = ctx.bot.heldItem?.name;
    if (held !== name) {
      return fail(
        "VERIFY_FAILED",
        `Expected to hold ${name}, holding ${held ?? "nothing"}`,
        Date.now() - started,
        true,
      );
    }
  } else {
    const equipped = slotStack(ctx.bot, equipmentSlot(ctx.bot, destination));
    if (equipped?.name !== name) {
      return fail(
        "VERIFY_FAILED",
        `Expected ${name} in ${destination}`,
        Date.now() - started,
        true,
      );
    }
  }
  return ok({ item: name, destination }, Date.now() - started);
}

export async function unequip(
  ctx: SkillContext,
  destination: EquipDestination = "hand",
): Promise<ActionResult<{ destination: EquipDestination }>> {
  const started = Date.now();
  const before =
    destination === "hand"
      ? ctx.bot.heldItem?.name
      : slotStack(ctx.bot, equipmentSlot(ctx.bot, destination))?.name;
  // Without a free slot Mineflayer throws what it takes off on the ground.
  if (before && ctx.bot.inventory.emptySlotCount?.() === 0) {
    return fail(
      "INVENTORY_FULL",
      `No free slot to put the ${before} away; it stays where it is`,
      Date.now() - started,
      true,
      { item: before },
    );
  }
  try {
    await ctx.bot.unequip(destination);
  } catch (error) {
    return fail(
      "EQUIP_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  const after =
    destination === "hand"
      ? ctx.bot.heldItem?.name
      : slotStack(ctx.bot, equipmentSlot(ctx.bot, destination))?.name;
  if (before && after === before) {
    return fail(
      "VERIFY_FAILED",
      `Still equipped ${after} in ${destination}`,
      Date.now() - started,
      true,
    );
  }
  return ok({ destination }, Date.now() - started);
}

export async function setQuickBarSlot(
  ctx: SkillContext,
  slot: number,
): Promise<ActionResult<{ slot: number }>> {
  const started = Date.now();
  if (slot < 0 || slot > 8) {
    return fail("INVALID_ARGUMENT", "quickBar slot must be 0-8", Date.now() - started, false);
  }
  try {
    ctx.bot.setQuickBarSlot(slot);
  } catch (error) {
    return fail(
      "EQUIP_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  }
  if (ctx.bot.quickBarSlot !== slot) {
    return fail(
      "VERIFY_FAILED",
      `quickBarSlot is ${ctx.bot.quickBarSlot}, expected ${slot}`,
      Date.now() - started,
      true,
    );
  }
  return ok({ slot }, Date.now() - started);
}

function findDroppedEntities(bot: Bot, itemName: string | undefined, maxDistance: number) {
  const origin = bot.entity?.position;
  if (!origin) return [];
  const wanted = itemName ? normalizeName(itemName) : undefined;
  return Object.values(bot.entities).filter((entity) => {
    if (!entity.position || origin.distanceTo(entity.position) > maxDistance) return false;
    const dropped = (entity as { getDroppedItem?: () => PrismarineItem | null }).getDroppedItem?.();
    const nested = (entity as { item?: { name?: string } }).item;
    const raw =
      `${entity.name ?? ""} ${entity.displayName ?? ""} ${dropped?.name ?? ""} ${nested?.name ?? ""}`.toLowerCase();
    const isItem = raw.includes("item") || Boolean(dropped) || Boolean(nested);
    if (!isItem) return false;
    if (!wanted) return true;
    if (dropped?.name === wanted || nested?.name === wanted) return true;
    if (raw.includes(wanted)) return true;
    // 1.21 item entities often have name "item" without a readable payload yet.
    return !dropped && !nested;
  });
}

export async function dropItem(
  ctx: SkillContext,
  itemName: string,
  count: number,
  purpose: DropPurpose,
  /** Where to throw. Default: up and straight ahead. */
  aim?: Vec3,
): Promise<
  ActionResult<{ item: string; count: number; purpose: DropPurpose; droppedEntityId?: number }>
> {
  const started = Date.now();
  const name = normalizeName(itemName);
  if (count <= 0) {
    return fail("INVALID_ARGUMENT", "drop count must be positive", Date.now() - started, false);
  }
  const reserved = assertUnreserved(ctx, name, count);
  if (reserved) return { ...reserved, durationMs: Date.now() - started };
  const stacks = findStacks(ctx, name);
  const physical = stacks.reduce((sum, stack) => sum + stack.count, 0);
  if (physical < count) {
    return fail(
      "ITEM_NOT_FOUND",
      `Have ${physical} ${name}, cannot drop ${count}`,
      Date.now() - started,
      true,
    );
  }
  const before = physical;
  const whole = stacks.find((stack) => stack.count === count);
  try {
    if (aim) await lookAtPosition(ctx, aim);
    else await ctx.bot.look(ctx.bot.entity?.yaw ?? 0, 1.2, true).catch(() => undefined);
    await wait(80);
    if (whole && count === whole.count) {
      const item = ctx.bot.inventory.slots[whole.slot];
      if (item?.name === name && typeof ctx.bot.tossStack === "function") {
        await ctx.bot.tossStack(item);
      } else {
        const typeId = item?.type ?? ctx.bot.registry.itemsByName[name]?.id;
        if (typeId === undefined) {
          return fail("ITEM_NOT_FOUND", `No ${name} type id to toss`, Date.now() - started, true);
        }
        await ctx.bot.toss(typeId, null, count);
      }
    } else {
      const type = ctx.bot.inventory.items().find((entry) => entry.name === name)?.type;
      if (type === undefined) {
        return fail("ITEM_NOT_FOUND", `No ${name} stack to toss`, Date.now() - started, true);
      }
      await ctx.bot.toss(type, null, count);
    }
  } catch (error) {
    return fail(
      "DROP_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
      {
        item: name,
        purpose,
      },
    );
  }
  const after = await waitForCount(ctx, name, (value) => value === before - count);
  if (!confirmDrop({ item: name, requested: count, before, after })) {
    return fail(
      "VERIFY_FAILED",
      `Drop of ${count} ${name} left count ${after} (was ${before})`,
      Date.now() - started,
      true,
      {
        item: name,
        purpose,
        before,
        after,
      },
    );
  }
  const nearby = findDroppedEntities(ctx.bot, name, 6);
  const droppedEntityId = nearby[0]?.id;
  ctx.events?.emit(
    createEvent(
      "ItemDropped",
      { item: name, count, purpose, droppedEntityId, gift: false },
      ctx.citizenId,
    ),
  );
  return ok({ item: name, count, purpose, droppedEntityId }, Date.now() - started);
}

export async function dropStack(
  ctx: SkillContext,
  stack: InventoryStackSnapshot,
  purpose: DropPurpose,
): Promise<ActionResult<{ item: string; count: number; purpose: DropPurpose }>> {
  return dropItem(ctx, stack.name, stack.count, purpose);
}

/** A drop this near is picked up without a step. */
const PICKUP_REACH = 1.6;

export async function pickupDroppedItem(
  ctx: SkillContext,
  itemName?: string,
  maxDistance = 8,
): Promise<ActionResult<{ item?: string; collected: number }>> {
  const started = Date.now();
  const name = itemName ? normalizeName(itemName) : undefined;
  if (name && !canReceive(ctx, name, 1)) {
    return fail(
      "INVENTORY_FULL",
      `Cannot pick up ${name}; inventory is full`,
      Date.now() - started,
      true,
    );
  }
  const before = name
    ? countItem(ctx, name)
    : ctx.bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
  const lying = () => findDroppedEntities(ctx.bot, name, maxDistance);
  if (lying().length === 0) await wait(400);
  // Never walk into water for a drop, as in collectItem (Atlas drowned doing this). One already within
  // reach needs no walking.
  const getBlock = botWorldGetter(ctx.bot);
  const drops = lying();
  const origin = ctx.bot.entity?.position;
  const inReach = (pos: NonNullable<typeof origin>) =>
    origin !== undefined && origin.distanceTo(pos) <= PICKUP_REACH;
  const found = drops.filter(
    ({ position }) => inReach(position) || !inWater(floorCell(position), getBlock),
  );
  if (found.length === 0 && drops.length > 0) {
    return fail(
      "PICKUP_FAILED",
      `The dropped ${name ?? "items"} lie in water, out of safe reach`,
      Date.now() - started,
      true,
      { reached: 0 },
    );
  }
  if (found.length === 0) {
    const sample = Object.values(ctx.bot.entities)
      .slice(0, 12)
      .map((entity) => entity.name ?? entity.displayName ?? String(entity.id));
    return fail(
      "ITEM_NOT_FOUND",
      `No dropped items nearby${name ? ` matching ${name}` : ""}`,
      Date.now() - started,
      true,
      {
        entities: sample,
      },
    );
  }
  let reached = 0;
  let drifted = 0;
  for (const entity of found.slice(0, 8)) {
    if (ctx.signal?.aborted) break;
    const pos = entity.position;
    if (!pos) continue;
    if (!inReach(pos)) {
      // It can have drifted into water while an earlier one was waited for.
      if (inWater(floorCell(pos), getBlock)) {
        drifted += 1;
        continue;
      }
      const move = await moveTo(ctx, { x: pos.x, y: pos.y, z: pos.z }, 2);
      if (!move.success) continue;
    }
    reached += 1;
    await wait(600);
    let mid = name
      ? countItem(ctx, name)
      : ctx.bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
    if (mid <= before) {
      await wait(1_800);
      await syncInventory(ctx.bot);
      mid = name
        ? countItem(ctx, name)
        : ctx.bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
    }
    if (mid > before) break;
  }
  await wait(500);
  const after = name
    ? await waitForCount(ctx, name, (value) => value > before, 3_000)
    : ctx.bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
  const collected = Math.max(0, after - before);
  if (collected <= 0) {
    return fail(
      "PICKUP_FAILED",
      reached === 0 && drifted > 0
        ? `The dropped ${name ?? "items"} lie in water, out of safe reach`
        : "Walked to drops but inventory did not increase",
      Date.now() - started,
      true,
      {
        reached,
      },
    );
  }
  ctx.events?.emit(
    createEvent("ItemPickedUp", { item: name, collected, gift: false }, ctx.citizenId),
  );
  return ok({ item: name, collected }, Date.now() - started);
}

async function resolveContainer(
  ctx: SkillContext,
  preferred?: ContainerTarget,
  names: string[] = ["chest", "barrel", "trapped_chest"],
): Promise<ActionResult<{ position: Vec3 }>> {
  const started = Date.now();
  if (preferred) {
    const cell = {
      x: Math.floor(preferred.x),
      y: Math.floor(preferred.y),
      z: Math.floor(preferred.z),
    };
    const existing = ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
    if (existing && !names.includes(existing.name)) {
      return fail(
        "CONTAINER_NOT_FOUND",
        "Preferred container is missing",
        Date.now() - started,
        true,
      );
    }
    const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, cell, {
      timeoutMs: ctx.timeoutMs ?? 12_000,
      signal: ctx.signal,
    });
    if (!move.success) return move;
    const after = ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
    if (!after || !names.includes(after.name)) {
      return fail(
        "CONTAINER_NOT_FOUND",
        "Preferred container is missing after navigation",
        Date.now() - started,
        true,
      );
    }
    return ok({ position: cell }, Date.now() - started);
  }
  const found = await findBlock(ctx, names, 16);
  if (!found.success) return found;
  const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, found.data.position, {
    timeoutMs: ctx.timeoutMs ?? 12_000,
    signal: ctx.signal,
  });
  if (!move.success) return move;
  return ok({ position: found.data.position }, Date.now() - started);
}

function containerCounts(chest: {
  containerItems: () => Array<{ name: string; count: number }>;
}): Record<string, number> {
  const contents: Record<string, number> = {};
  for (const item of chest.containerItems()) {
    contents[item.name] = (contents[item.name] ?? 0) + item.count;
  }
  return contents;
}

function containerAccessFailure(
  ctx: SkillContext,
  position: Vec3,
  started: number,
): ActionResult<never> | undefined {
  if (ctx.signal?.aborted)
    return fail("CANCELLED", "Container access cancelled", Date.now() - started, false);
  if (ctx.authorizeContainer && !ctx.authorizeContainer(position))
    return fail(
      "ACCESS_DENIED",
      "Container access is no longer authorized",
      Date.now() - started,
      false,
    );
  return undefined;
}

type CursorWindow = {
  selectedItem?: unknown;
  slots?: unknown[];
  inventoryStart?: number;
};

/**
 * A transfer that stops partway leaves the rest of the stack on the cursor. Put it back where it
 * came from before closing, or the inventory reads short until the server catches up.
 */
async function returnCursor(
  ctx: SkillContext,
  window: CursorWindow,
  side: "inventory" | "container",
): Promise<void> {
  const start = window.inventoryStart;
  // A chest the server already closed would send the click to another window.
  if (!window.selectedItem || start === undefined) return;
  if ((ctx.bot.currentWindow as unknown) !== window) return;
  const [from, to] = side === "inventory" ? [start, start + 36] : [0, start];
  for (let slot = from; slot < to; slot += 1) {
    if (window.slots?.[slot]) continue;
    try {
      await ctx.bot.clickWindow(slot, 0, 0);
    } catch {
      // Best effort: closing the window returns it too, and the counts below stay cautious.
    }
    return;
  }
}

/**
 * Take `count` out of one stack, all clicks in one go, so that nothing stays in hand while waiting for
 * the server. A part of a stack is first set apart in a free slot, and then moved over as a whole.
 * The result reads, once the server has confirmed, how many came out of the chest: the counts before
 * and after cannot tell, as others put the same item in or the citizen picks some up meanwhile.
 */
async function takeOut(
  bot: Bot,
  chest: Chest,
  type: number,
  count: number,
): Promise<(() => number) | undefined> {
  const source = chest.slots?.slice(0, chest.inventoryStart).find((item) => item?.type === type);
  const part = source && count < source.count;
  const spare = part
    ? (chest.firstEmptySlotRange(0, chest.inventoryStart) ??
      chest.firstEmptySlotRange(chest.inventoryStart, chest.inventoryEnd))
    : source?.slot;
  if (!source || spare === null || spare === undefined) {
    // Mineflayer's withdraw() refuses without an empty slot, even when a stack has room to join.
    if (bot.inventory.emptySlotCount?.() !== 0) await chest.withdraw(type, null, count);
    else
      await bot.transfer({
        window: chest,
        itemType: type,
        metadata: null,
        count,
        sourceStart: 0,
        sourceEnd: chest.inventoryStart,
        destStart: chest.inventoryStart,
        destEnd: chest.inventoryEnd,
      } as unknown as Parameters<Bot["transfer"]>[0]);
    return undefined;
  }
  const from = source.slot;
  if (part) {
    await bot.clickWindow(from, 0, 0);
    for (let put = 0; put < count; put += 1) await bot.clickWindow(spare, 1, 0);
    await bot.clickWindow(from, 0, 0);
  }
  const inSpare = () => (chest.slots[spare]?.type === type ? chest.slots[spare].count : 0);
  if (spare >= chest.inventoryStart) return () => Math.min(count, inSpare());
  // Every full answer from here on: one shows the slot just before it is moved over, a later one just after.
  const seen: number[] = [];
  const see = () => void seen.push(inSpare());
  const event = `setWindowItems:${chest.id}`;
  const events = bot as unknown as {
    on(event: string, listener: () => void): void;
    removeListener(event: string, listener: () => void): void;
    _syncWindow(window: unknown): Promise<void>;
  };
  events.on(event, see);
  void events._syncWindow(chest);
  await bot.clickWindow(spare, 0, 1);
  return () => {
    events.removeListener(event, see);
    return Math.max(0, ...seen.slice(1).map((after, i) => seen[i]! - after));
  };
}

/**
 * Someone else can use the slot just before the rest of a stack goes back into it. Then the rest, or
 * what they put there, is in hand, and closing would give it to the citizen: put it back in the chest.
 * With no room there, the citizen keeps some of the item it asked for rather than anything else.
 * False when the server did not confirm it.
 */
async function handBack(bot: Bot, session: WindowSession<Chest>, type: number): Promise<boolean> {
  const chest = session.window;
  for (let tries = 0; chest.selectedItem && tries < 5; tries += 1) {
    const { type: held, stackSize } = chest.selectedItem;
    const inside = chest.slots.slice(0, chest.inventoryStart);
    const joins = inside.findIndex((item) => item?.type === held && item.count < stackSize);
    let slot = joins >= 0 ? joins : inside.findIndex((item) => !item);
    if (slot < 0 && held !== type) slot = inside.findIndex((item) => item?.type === type);
    if (slot < 0) return true;
    await bot.clickWindow(slot, 0, 0);
    if (!(await session.confirm())) return false;
  }
  return true;
}

/** How long to look into a chest again after a move that was not confirmed. */
const LOOK_AGAIN_MS = 3_000;
/** For how long a move that stayed unconfirmed counts towards the next try. */
const UNCONFIRMED_MS = 120_000;

type Chest = Awaited<ReturnType<Bot["openContainer"]>>;
type ChestBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

/** Open the chest once more and read what the server says is in it. Undefined when that fails. */
async function lookAgain(
  ctx: SkillContext,
  block: ChestBlock,
): Promise<Record<string, number> | undefined> {
  if (ctx.authorizeContainer && !ctx.authorizeContainer(block.position)) return undefined;
  let session: WindowSession<Chest> | undefined;
  try {
    session = await WindowSession.open(
      // What was moved must be known, also when the citizen is stopped now.
      { ...ctx, signal: undefined },
      block.name,
      () => ctx.bot.openContainer(block),
      LOOK_AGAIN_MS,
    );
    return containerCounts(session.window);
  } catch {
    return undefined;
  } finally {
    await session?.finish();
  }
}

type Unconfirmed = { at: number; citizen: number; container: number };
const unconfirmedMoves = new WeakMap<object, Map<string, Unconfirmed>>();

/**
 * The counts a move starts from. When the last try of the same move was never confirmed, it may
 * have happened: then count from before that one, so that a new try does not move it twice.
 */
function countsBefore(
  bot: Bot,
  key: string,
  now: { citizen: number; container: number },
  moves: "in" | "out",
): { citizen: number; container: number } {
  const pending = unconfirmedMoves.get(bot);
  const last = pending?.get(key);
  pending?.delete(key);
  if (!last || Date.now() - last.at > UNCONFIRMED_MS) return now;
  const sign = moves === "in" ? 1 : -1;
  const moved = Math.min(
    sign * (now.container - last.container),
    sign * (last.citizen - now.citizen),
  );
  if (moved <= 0) return now;
  return { citizen: now.citizen + sign * moved, container: now.container - sign * moved };
}

function rememberUnconfirmed(
  bot: Bot,
  key: string,
  before: { citizen: number; container: number },
): void {
  const pending = unconfirmedMoves.get(bot) ?? new Map<string, Unconfirmed>();
  pending.set(key, { at: Date.now(), ...before });
  unconfirmedMoves.set(bot, pending);
}

/** Whether the last try to move this item was never confirmed: how much is still to move is then open. */
function hasUnconfirmed(bot: Bot, moves: "in" | "out", name: string): boolean {
  return [...(unconfirmedMoves.get(bot) ?? [])].some(
    ([key, { at }]) => key.startsWith(`${moves} ${name} `) && Date.now() - at <= UNCONFIRMED_MS,
  );
}

const moveKey = (moves: "in" | "out", name: string, { x, y, z }: Vec3) =>
  `${moves} ${name} ${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

export async function depositItem(
  ctx: SkillContext,
  itemName: string,
  count?: number,
  container?: ContainerTarget,
): Promise<
  ActionResult<{
    deposited: number;
    item: string;
    citizenAfter: number;
    containerAfter: number;
    position: Vec3;
    /** Set when the chest holds less than was put in: someone took it out again. */
    note?: string;
  }>
> {
  const started = Date.now();
  const name = normalizeName(itemName);
  const want = count ?? availableUnreservedCount(ctx, name);
  if (!hasUnconfirmed(ctx.bot, "in", name)) {
    if (want <= 0)
      return fail("ITEM_NOT_FOUND", `No unreserved ${name} to deposit`, Date.now() - started, true);
    const reserved = assertUnreserved(ctx, name, want);
    if (reserved) return { ...reserved, durationMs: Date.now() - started };
  }
  const found = await resolveContainer(ctx, container);
  if (!found.success) return found;
  const access = containerAccessFailure(ctx, found.data.position, started);
  if (access) return access;
  const block = ctx.bot.blockAt(
    new Vec3Class(
      Math.floor(found.data.position.x),
      Math.floor(found.data.position.y),
      Math.floor(found.data.position.z),
    ),
  );
  if (!block) {
    return fail("CONTAINER_NOT_FOUND", "Container vanished", Date.now() - started, true);
  }
  let session: WindowSession<Chest> | undefined;
  // Every way out closes the window: a left-open chest blocks later crafting and storage.
  const close = async () => session?.finish();
  try {
    session = await WindowSession.open(ctx, block.name, () => ctx.bot.openContainer(block));
    const chest = session.window;
    const afterOpen = containerAccessFailure(ctx, found.data.position, started);
    if (afterOpen) {
      await close();
      return afterOpen;
    }
    const key = moveKey("in", name, found.data.position);
    const now = { citizen: countItem(ctx, name), container: containerCounts(chest)[name] ?? 0 };
    const before = countsBefore(ctx.bot, key, now, "in");
    const { citizen: citizenBefore, container: containerBefore } = before;
    /** What an earlier try that was never confirmed turns out to have moved. */
    const already = Math.abs(now.container - containerBefore);
    // Without a number, all of what is held now is meant.
    const left = count === undefined ? want : want - already;
    const reserved = left > 0 ? assertUnreserved(ctx, name, left) : undefined;
    if (reserved) {
      await close();
      return { ...reserved, durationMs: Date.now() - started };
    }
    const stack = ctx.bot.inventory.items().find((item) => item.name === name);
    if (!stack && already === 0) {
      await close();
      return fail("ITEM_NOT_FOUND", `No ${name} in inventory`, Date.now() - started, true);
    }
    const beforeDeposit = containerAccessFailure(ctx, found.data.position, started);
    if (beforeDeposit) {
      await close();
      return beforeDeposit;
    }
    // A transfer can fail after moving part of the items: count what moved before judging it.
    let moveError: unknown;
    try {
      if (stack && left > 0) await chest.deposit(stack.type, null, Math.min(left, stack.count));
    } catch (error) {
      moveError = error;
      await returnCursor(ctx, chest as unknown as CursorWindow, "inventory");
    }
    const confirmed = await session.confirm();
    let contents = confirmed ? containerCounts(chest) : undefined;
    await close();
    // The clicks may have worked all the same: only the chest itself can tell.
    if (!session.died) contents ??= await lookAgain(ctx, block);
    // Everything carried fell to the ground: what is gone from the inventory proves nothing.
    if (session.died) throw session.lost(block.name);
    if (!contents) {
      rememberUnconfirmed(ctx.bot, key, before);
      return fail(
        "DEPOSIT_FAILED",
        `The server has not confirmed whether the ${name} went into the ${block.name}`,
        Date.now() - started,
        true,
      );
    }
    const containerAfter = contents[name] ?? 0;
    moveError ??= session.lost(block.name);
    // After a failed transfer there may be nothing to wait for: an abort ends it.
    const citizenAfter = await waitForCount(
      ctx,
      name,
      (value) => value < citizenBefore,
      undefined,
      moveError ? ctx.signal : undefined,
    );
    if (session.died) throw session.lost(block.name);
    // What left the citizen went through this window. Others may have taken it out again since, so the
    // chest can hold less than that, but nothing is claimed that is still held.
    const deposited = citizenBefore - citizenAfter;
    const gained = containerAfter - containerBefore;
    if (deposited <= 0) {
      if (moveError) throw moveError;
      return fail(
        "DEPOSIT_FAILED",
        `Deposit of ${name} did not move items (citizen ${citizenBefore}->${citizenAfter}, chest ${containerBefore}->${containerAfter})`,
        Date.now() - started,
        true,
      );
    }
    ctx.events?.emit(
      createEvent(
        "ItemDeposited",
        { item: name, count: deposited, position: found.data.position },
        ctx.citizenId,
      ),
    );
    return ok(
      {
        deposited,
        item: name,
        citizenAfter,
        containerAfter,
        position: found.data.position,
        ...(gained < deposited
          ? {
              note: `${deposited} left the inventory, the ${block.name} no longer holds ${gained > 0 ? "all of " : ""}them`,
            }
          : {}),
      },
      Date.now() - started,
    );
  } catch (error) {
    if (error instanceof WindowOpenError && error.cancelled)
      return fail("CANCELLED", error.message, Date.now() - started, false);
    return fail(
      "CONTAINER_BUSY",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  } finally {
    await close();
  }
}

export async function withdrawItem(
  ctx: SkillContext,
  itemName: string,
  count = 1,
  container?: ContainerTarget,
): Promise<
  ActionResult<{ item: string; count: number; citizenAfter: number; containerAfter: number }>
> {
  const started = Date.now();
  const name = normalizeName(itemName);
  if (!hasUnconfirmed(ctx.bot, "out", name) && !canReceive(ctx, name, count)) {
    return fail(
      "INVENTORY_FULL",
      `Cannot withdraw ${count} ${name}; not enough capacity`,
      Date.now() - started,
      true,
    );
  }
  const found = await resolveContainer(ctx, container);
  if (!found.success) return found;
  const access = containerAccessFailure(ctx, found.data.position, started);
  if (access) return access;
  const block = ctx.bot.blockAt(
    new Vec3Class(
      Math.floor(found.data.position.x),
      Math.floor(found.data.position.y),
      Math.floor(found.data.position.z),
    ),
  );
  if (!block) {
    return fail("CONTAINER_NOT_FOUND", "Container vanished", Date.now() - started, true);
  }
  let session: WindowSession<Chest> | undefined;
  // Every way out closes the window: a left-open chest blocks later crafting and storage.
  const close = async () => session?.finish();
  try {
    session = await WindowSession.open(ctx, block.name, () => ctx.bot.openContainer(block));
    const chest = session.window;
    const afterOpen = containerAccessFailure(ctx, found.data.position, started);
    if (afterOpen) {
      await close();
      return afterOpen;
    }
    const key = moveKey("out", name, found.data.position);
    const now = { citizen: countItem(ctx, name), container: containerCounts(chest)[name] ?? 0 };
    const before = countsBefore(ctx.bot, key, now, "out");
    const { citizen: citizenBefore, container: containerBefore } = before;
    /** What an earlier try that was never confirmed turns out to have moved. */
    const already = Math.abs(now.container - containerBefore);
    const left = count - already;
    if (left > 0 && !canReceive(ctx, name, left)) {
      await close();
      return fail(
        "INVENTORY_FULL",
        `Cannot withdraw ${left} ${name}; not enough capacity`,
        Date.now() - started,
        true,
      );
    }
    const stack = chest.containerItems().find((item) => item.name === name);
    if (!stack && already === 0) {
      await close();
      return fail("ITEM_NOT_FOUND", `Container has no ${name}`, Date.now() - started, true, {
        contents: containerCounts(chest),
      });
    }
    const beforeWithdraw = containerAccessFailure(ctx, found.data.position, started);
    if (beforeWithdraw) {
      await close();
      return beforeWithdraw;
    }
    // A transfer can fail after moving part of the items: count what moved before judging it.
    let moveError: unknown;
    let cameOut: (() => number) | undefined;
    try {
      if (stack && left > 0)
        cameOut = await takeOut(ctx.bot, chest, stack.type, Math.min(left, stack.count));
      else cameOut = () => 0;
    } catch (error) {
      moveError = error;
      await returnCursor(ctx, chest as unknown as CursorWindow, "container");
    }
    let confirmed = await session.confirm();
    if (confirmed && stack && chest.selectedItem)
      confirmed = await handBack(ctx.bot, session, stack.type);
    let taken = cameOut?.();
    // The server gives what is still in hand to the citizen; when it closed the chest by itself, unseen.
    if (!confirmed) taken = undefined;
    const inHand = chest.selectedItem?.type === stack?.type ? (chest.selectedItem?.count ?? 0) : 0;
    if (taken !== undefined) taken += inHand;
    let contents = confirmed ? containerCounts(chest) : undefined;
    await close();
    // The clicks may have worked all the same: only the chest itself can tell.
    if (!session.died) contents ??= await lookAgain(ctx, block);
    // Everything carried fell to the ground: what is gone from the inventory proves nothing.
    if (session.died) throw session.lost(block.name);
    if (!contents) {
      rememberUnconfirmed(ctx.bot, key, before);
      return fail(
        "WITHDRAW_FAILED",
        `The server has not confirmed whether the ${name} came out of the ${block.name}`,
        Date.now() - started,
        true,
      );
    }
    const containerAfter = contents[name] ?? 0;
    moveError ??= session.lost(block.name);
    // After a failed transfer there may be nothing to wait for: an abort ends it.
    const citizenAfter = await waitForCount(
      ctx,
      name,
      // What was in hand arrives only after the rest.
      (value) => value > citizenBefore + (inHand > 0 ? (taken ?? 1) - 1 : 0),
      undefined,
      moveError ? ctx.signal : undefined,
    );
    if (session.died) throw session.lost(block.name);
    // Not known what came out of the chest: then no more is claimed than the chest lost.
    const out = taken === undefined ? containerBefore - containerAfter : already + taken;
    const gained = Math.min(citizenAfter - citizenBefore, out);
    if (gained <= 0) {
      if (moveError) throw moveError;
      return fail(
        "VERIFY_FAILED",
        `Withdraw of ${name} did not move items`,
        Date.now() - started,
        true,
      );
    }
    ctx.events?.emit(createEvent("ItemWithdrawn", { item: name, count: gained }, ctx.citizenId));
    return ok({ item: name, count: gained, citizenAfter, containerAfter }, Date.now() - started);
  } catch (error) {
    if (error instanceof WindowOpenError && error.cancelled)
      return fail("CANCELLED", error.message, Date.now() - started, false);
    return fail(
      "WITHDRAW_FAILED",
      error instanceof Error ? error.message : String(error),
      Date.now() - started,
      true,
    );
  } finally {
    await close();
  }
}

export async function transferItemToCitizen(
  giver: SkillContext,
  receiver: SkillContext,
  itemName: string,
  count: number,
): Promise<
  ActionResult<{
    item: string;
    count: number;
    giverAfter: number;
    receiverAfter: number;
  }>
> {
  const started = Date.now();
  const name = normalizeName(itemName);
  const reservationId = `transfer:${giver.citizenId ?? "giver"}:${name}:${started}`;
  const reserved = assertUnreserved(giver, name, count);
  if (reserved) return { ...reserved, durationMs: Date.now() - started };
  if (!canReceive(receiver, name, count)) {
    return fail(
      "RECIPIENT_FULL",
      `Recipient cannot receive ${count} ${name}`,
      Date.now() - started,
      true,
    );
  }
  reserveItems(giver, reservationId, name, count, "TRANSFER");
  const giverPos = giver.body.position();
  const receiverPos = receiver.body.position();
  if (!giverPos || !receiverPos) {
    releaseReservation(giver, reservationId);
    return fail(
      "NOT_CONNECTED",
      "Both bodies must be spawned for a transfer",
      Date.now() - started,
      true,
    );
  }
  const distApart = Math.hypot(
    giverPos.x - receiverPos.x,
    giverPos.y - receiverPos.y,
    giverPos.z - receiverPos.z,
  );
  if (distApart > 3.5) {
    const meet = {
      x: (giverPos.x + receiverPos.x) / 2,
      y: (giverPos.y + receiverPos.y) / 2,
      z: (giverPos.z + receiverPos.z) / 2,
    };
    const movedGiver = await moveTo(giver, meet, 2.5);
    const movedReceiver = await moveTo(receiver, meet, 2.5);
    if (!movedGiver.success && !movedReceiver.success) {
      releaseReservation(giver, reservationId);
      return fail(
        "TARGET_UNREACHABLE",
        "Could not bring both bodies into transfer range",
        Date.now() - started,
        true,
      );
    }
  }
  const giverNow = giver.body.position();
  const receiverNow = receiver.body.position();
  if (giverNow && receiverNow) {
    const close = Math.hypot(giverNow.x - receiverNow.x, giverNow.z - receiverNow.z);
    if (close > 2.2) {
      await moveTo(receiver, { x: giverNow.x + 1, y: giverNow.y, z: giverNow.z }, 1.5);
    }
  }
  await lookAtPosition(giver, receiver.body.position() ?? giverNow ?? giverPos);
  releaseReservation(giver, reservationId);
  const giverBefore = countItem(giver, name);
  const receiverBefore = countItem(receiver, name);
  const dropped = await dropItem(giver, name, count, "TRANSFER");
  if (!dropped.success) {
    return fail("TRANSFER_INCOMPLETE", dropped.error, Date.now() - started, true, {
      cause: "DROP_FAILED" satisfies TransferFailureCause,
      item: name,
    });
  }
  giver.bot.setControlState("back", true);
  await wait(350);
  giver.bot.clearControlStates();
  const picked = await pickupDroppedItem(receiver, name, 16);
  const giverAfter = countItem(giver, name);
  const receiverAfter = countItem(receiver, name);
  if (
    confirmTransfer({
      item: name,
      count,
      giverBefore,
      giverAfter,
      receiverBefore,
      receiverAfter,
    })
  ) {
    giver.events?.emit(
      createEvent(
        "ResourceTransferred",
        {
          item: name,
          count,
          from: giver.citizenId,
          to: receiver.citizenId,
          gift: false,
          physical: true,
        },
        giver.citizenId,
      ),
    );
    giver.events?.emit(
      createEvent(
        "ItemTransferCompleted",
        { item: name, count, giver: giver.citizenId, receiver: receiver.citizenId, gift: false },
        giver.citizenId,
      ),
    );
    return ok({ item: name, count, giverAfter, receiverAfter }, Date.now() - started);
  }
  const otherCollector = Boolean(
    findDroppedEntities(giver.bot, name, 12).length === 0 &&
    receiverAfter === receiverBefore &&
    giverAfter === giverBefore - count,
  );
  const cause = classifyIncompleteTransfer({
    giverLost: giverBefore - giverAfter,
    receiverGained: receiverAfter - receiverBefore,
    requested: count,
    recipientCouldReceive: canReceive(receiver, name, count),
    otherCollector,
    dropFailed: !dropped.success,
    pickupFailed: !picked.success,
    recipientMoved: Boolean(
      receiver.body.position() &&
      giver.body.position() &&
      distance3(receiver.body.position()!, giver.body.position()!) > 8,
    ),
  });
  return fail(
    "TRANSFER_INCOMPLETE",
    `Physical transfer of ${count} ${name} did not complete (${cause})`,
    Date.now() - started,
    true,
    {
      cause,
      gift: false,
      giverBefore,
      giverAfter,
      receiverBefore,
      receiverAfter,
      pickupCode: picked.success ? undefined : picked.code,
    },
  );
}

function distance3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function edibleItems(ctx: SkillContext): Array<{ name: string; count: number }> {
  const knowledge = minecraftKnowledge();
  return listInventory(ctx).filter((item) => knowledge.isFood(item.name));
}

export function toolsOwned(ctx: SkillContext): string[] {
  const knowledge = minecraftKnowledge();
  return listInventory(ctx)
    .filter((item) => knowledge.isTool(item.name))
    .map((item) => item.name);
}

export type ToolDurabilityFact = {
  tool: string;
  remaining?: number;
  max?: number;
  nearBreaking: boolean;
  known: boolean;
};

export function durabilityFromItem(item: {
  name: string;
  durabilityUsed?: number;
  maxDurability?: number;
}): ToolDurabilityFact {
  const max = item.maxDurability;
  const used = item.durabilityUsed;
  if (typeof max !== "number" || typeof used !== "number" || max <= 0) {
    return { tool: item.name, nearBreaking: false, known: false };
  }
  const remaining = Math.max(0, max - used);
  return { tool: item.name, remaining, max, nearBreaking: remaining / max < 0.12, known: true };
}

export function toolDurabilityFacts(ctx: SkillContext): ToolDurabilityFact[] {
  return ctx.bot.inventory
    .items()
    .filter((item) =>
      /_(pickaxe|axe|sword|hoe|shovel|helmet|chestplate|leggings|boots)$/.test(item.name),
    )
    .map((item) => durabilityFromItem(item));
}

export function buildingItems(ctx: SkillContext): Array<{ name: string; count: number }> {
  return listInventory(ctx).filter(
    (item) =>
      item.name.endsWith("_planks") ||
      item.name.endsWith("_log") ||
      item.name === "cobblestone" ||
      item.name === "dirt" ||
      item.name === "crafting_table" ||
      item.name.endsWith("_door"),
  );
}

export function findInventoryItem(
  ctx: SkillContext,
  name: string,
): { name: string; count: number } | undefined {
  const n = normalizeName(name);
  const count = countItem(ctx, n);
  return count > 0 ? { name: n, count } : undefined;
}

export { type DropPurpose };
