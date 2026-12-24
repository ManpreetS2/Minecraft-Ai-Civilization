/**
 * Offline test helper, NOT used by production code and never connected to Minecraft: Mineflayer's own
 * inventory and crafting code talking to a model of the server's side of the player inventory.
 *
 * The server decides every click on its own state. It answers a click made with an old state id with
 * the full inventory, and otherwise sends only what differs from what the client claimed.
 * UNVERIFIED against a live server: this follows the vanilla rules, it is not a recording of Paper.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { patchMineflayerCrafting } from "@civ/minecraft-adapter";
import type { SkillContext } from "../context.js";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const VERSION = "1.21.11";
const registry = require("prismarine-registry")(VERSION);
const Item = require("prismarine-item")(registry);

type Stack = { name: string; count: number } | null;
type Click = {
  slot: number;
  mouseButton: number;
  mode: number;
  stateId: number;
  changedSlots: Array<{ location: number; item: unknown }>;
};

const GRID = [1, 2, 3, 4];
const FIRST_STORAGE = 9;
const FIRST_HOTBAR = 36;
const END_STORAGE = 45;

const copy = (stack: Stack): Stack => (stack ? { ...stack } : null);
const equal = (a: Stack, b: Stack) => a?.name === b?.name && a?.count === b?.count;
const toPacket = (stack: Stack): unknown =>
  Item.toNotch(stack && new Item(registry.itemsByName[stack.name].id, stack.count));
const fromPacket = (packet: unknown): Stack => {
  const item = Item.fromNotch(packet) as Stack;
  return item ? { name: item.name, count: item.count } : null;
};

/** `inventory` is by window slot: 9..35 is the main inventory, 36..44 the hotbar. */
export function createInventoryServer(
  inventory: Record<number, { name: string; count: number }>,
  latencyMs: number,
) {
  const slots: Stack[] = Array.from({ length: 46 }, (_, slot) => copy(inventory[slot] ?? null));
  /** What the server believes the client shows. */
  const shown: Stack[] = slots.map(copy);
  let cursor: Stack = null;
  const thrown: Stack[] = [];
  let stateId = 0;

  const client = new EventEmitter() as EventEmitter & {
    write(name: string, packet: Click): void;
  };
  client.setMaxListeners(0);
  // Equal delays keep the order in which packets were sent.
  const send = (name: string, packet: object) => {
    stateId += 1;
    const stamped = { windowId: 0, stateId, ...packet };
    setTimeout(() => client.emit(name, stamped), latencyMs);
  };
  const sendSlot = (slot: number) => {
    shown[slot] = copy(slots[slot]!);
    send("set_slot", { slot, item: toPacket(slots[slot]!) });
  };
  const sendAll = () => {
    slots.forEach((stack, slot) => (shown[slot] = copy(stack)));
    send("window_items", { items: slots.map(toPacket), carriedItem: toPacket(cursor) });
  };
  const sendChanges = () => {
    slots.forEach((stack, slot) => {
      if (!equal(stack, shown[slot]!)) sendSlot(slot);
    });
  };

  const updateResult = () => {
    const used = GRID.flatMap((slot) => slots[slot] ?? []);
    slots[0] = null;
    if (used.length === 1 && used[0]!.name.endsWith("_log"))
      slots[0] = { name: used[0]!.name.replace("_log", "_planks"), count: 4 };
    if (used.length === 4 && used.every((stack) => stack.name.endsWith("_planks")))
      slots[0] = { name: "crafting_table", count: 1 };
    sendSlot(0);
  };

  const moveToStorage = (slot: number) => {
    const from = slots[slot];
    if (!from) return;
    const storage = slots.slice(FIRST_STORAGE, END_STORAGE);
    const same = storage.find(
      (stack) => stack?.name === from.name && stack.count + from.count <= 64,
    );
    if (same) same.count += from.count;
    else {
      const free = storage.findIndex((stack) => !stack);
      if (free < 0) return;
      slots[FIRST_STORAGE + free] = from;
    }
    slots[slot] = null;
  };

  const press = (slot: number, right: boolean) => {
    const there = slots[slot]!;
    if (slot === 0) {
      if (!there || (cursor && cursor.name !== there.name)) return;
      cursor = { name: there.name, count: there.count + (cursor?.count ?? 0) };
      for (const cell of GRID) {
        const stack = slots[cell];
        if (stack && --stack.count === 0) slots[cell] = null;
      }
    } else if (!cursor) {
      if (!there) return;
      const count = right ? Math.ceil(there.count / 2) : there.count;
      cursor = { name: there.name, count };
      there.count -= count;
      if (there.count === 0) slots[slot] = null;
    } else if (!there || there.name === cursor.name) {
      const count = Math.min(right ? 1 : cursor.count, 64 - (there?.count ?? 0));
      slots[slot] = { name: cursor.name, count: (there?.count ?? 0) + count };
      cursor.count -= count;
      if (cursor.count === 0) cursor = null;
    } else {
      slots[slot] = cursor;
      cursor = there;
    }
  };

  let clicks = 0;
  let pickUpAt: { click: number; name: string } | undefined;
  const pickUp = (name: string) => {
    const same = slots.findIndex((stack, slot) => slot >= FIRST_STORAGE && stack?.name === name);
    const hotbar = slots.findIndex((stack, slot) => slot >= FIRST_HOTBAR && !stack);
    const slot = same >= 0 ? same : hotbar;
    slots[slot] = { name, count: (slots[slot]?.count ?? 0) + 1 };
    sendChanges();
  };

  const handleClick = (click: Click) => {
    if (click.slot !== -999 && ++clicks === pickUpAt?.click) pickUp(pickUpAt.name);
    const old = click.stateId !== stateId;
    if (click.slot === -999) {
      // Mode 5 is the no-op Mineflayer uses to ask for the full inventory.
      if (click.mode === 0 && cursor) {
        thrown.push(cursor);
        cursor = null;
      }
    } else {
      if (click.mode === 1) moveToStorage(click.slot);
      else press(click.slot, click.mouseButton === 1);
      if (click.slot <= 4) updateResult();
    }
    for (const { location, item } of click.changedSlots) shown[location] = fromPacket(item);
    if (old) sendAll();
    else sendChanges();
  };
  client.write = (name, packet) => {
    if (name === "window_click") setTimeout(() => handleClick(packet), latencyMs);
  };

  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    registry,
    version: VERSION,
    supportFeature: (feature: string) => registry.supportFeature(feature) as boolean,
    entity: { position: new Vec3(0, 64, 0), id: 1 },
    entities: {},
    blockAt: () => null,
    findBlock: () => null,
    findBlocks: () => [],
    activateBlock: async () => undefined,
  });
  bot.setMaxListeners(0);
  for (const plugin of ["simple_inventory", "inventory", "craft"])
    require(`./lib/plugins/${plugin}.js`)(bot, { hideErrors: true });
  client.emit("login", {});
  client.emit("held_item_slot", { slot: 0 });
  patchMineflayerCrafting(bot as unknown as Parameters<typeof patchMineflayerCrafting>[0]);

  return {
    ctx: { bot } as unknown as SkillContext,
    thrown,
    /** Sends the first full inventory and waits for it. */
    async join() {
      sendAll();
      await new Promise((resolve) => setTimeout(resolve, latencyMs + 5));
    },
    /** A dropped item is picked up just before the server handles this click. The hotbar fills first. */
    pickUpBeforeClick(click: number, name: string) {
      pickUpAt = { click, name };
    },
    /** What the server holds, by item name, in the inventory proper. */
    held() {
      const bag: Record<string, number> = {};
      for (const stack of slots.slice(FIRST_STORAGE, END_STORAGE))
        if (stack) bag[stack.name] = (bag[stack.name] ?? 0) + stack.count;
      return bag;
    },
    /** Items on the cursor or in the 2x2 grid: out of the citizen's reach. */
    stranded: () => [cursor, ...GRID.map((slot) => slots[slot]!)].filter((stack) => stack !== null),
  };
}
