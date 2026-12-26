/**
 * Offline test helper, NOT used by production code and never connected to Minecraft: a complete
 * Mineflayer 4.39.1 bot, all its own plugins, talking to a small model of the server's side.
 *
 * The model decides everything on its own state and answers after `latencyMs`, block changes first and
 * the acknowledgement after them, as the vanilla server does at the end of a tick.
 * UNVERIFIED against a live server: this follows the vanilla rules, it is not a recording of Paper.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mineflayer, { type Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  createNavigationBackend,
  MinecraftBody,
  setNavigationBackend,
} from "@civ/minecraft-adapter";
import { loadConfig, ok } from "@civ/shared";
import type { SkillContext } from "../context.js";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const VERSION = "1.21.11";
const registry = require("prismarine-registry")(VERSION);
const Item = require("prismarine-item")(registry);
const Block = require("prismarine-block")(registry);
const Chunk = require("prismarine-chunk")(registry);

type Pos = { x: number; y: number; z: number };
export type Stack = { name: string; count: number } | null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw protocol packets
type Packet = any;

const copy = (stack: Stack | undefined): Stack => (stack ? { ...stack } : null);
const same = (a: Stack, b: Stack) => a?.name === b?.name && a?.count === b?.count;
const toPacket = (stack: Stack): unknown =>
  Item.toNotch(stack && new Item(registry.itemsByName[stack.name].id, stack.count));
const fromPacket = (packet: unknown): Stack => {
  const item = Item.fromNotch(packet) as Stack;
  return item ? { name: item.name, count: item.count } : null;
};
const key = (p: Pos) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
export const stateOf = (name: string, properties?: Record<string, unknown>): number =>
  properties
    ? (Block.fromProperties(name, properties, 0).stateId as number)
    : (registry.blocksByName[name].defaultState as number);
const nameOf = (state: number) => Block.fromStateId(state, 0).name as string;

const GRID: Record<string, number> = { inventory: 4, crafting_table: 9 };
const MENU: Record<string, { type: string; size: number }> = {
  chest: { type: "minecraft:generic_9x3", size: 27 },
  crafting_table: { type: "minecraft:crafting", size: 10 },
  furnace: { type: "minecraft:furnace", size: 3 },
};

/** These tests are about the hands: every walk succeeds without a step. Undo with `walkAgain`. */
export function standStill(): void {
  const here = async (_bot: unknown, target: Pos) => ok({ position: target, distance: 1 }, 1);
  setNavigationBackend({
    ...createNavigationBackend("pathfinder"),
    navigateToPosition: here,
    navigateNear: here,
    navigateToInteractWithBlock: here,
    navigateToPlaceBlock: here,
  });
}
export const walkAgain = () => setNavigationBackend(createNavigationBackend("pathfinder"));

export type PaperOptions = {
  latencyMs?: number;
  /** Player slots by inventory window number: 9..35 main, 36..44 hotbar. */
  inventory?: Record<number, { name: string; count: number }>;
  blocks?: Array<{ at: Pos; name: string; properties?: Record<string, unknown> }>;
  food?: number;
  timeOfDay?: number;
};

export async function createPaperServer(options: PaperOptions = {}) {
  /** Faults a test can switch on and off. */
  const rules = {
    /** Above 0: handle what the client sends only once per tick of this length, as Paper does. */
    tickMs: 0,
    latencyMs: options.latencyMs ?? 10,
    /** "silent": only the acknowledgement answers. "corrected": the block is sent back as well. */
    refuseDig: undefined as undefined | "silent" | "corrected",
    /** The server's dig takes this many times longer than the client reckons. */
    digFactor: 1,
    refusePlace: false,
    /** Extra delay before a placed block (and before its second half) is sent. */
    placeDelayMs: 0,
    secondHalfDelayMs: 0,
    openDelayMs: 0,
    /** Never answer a click on a container. */
    ignoreOpen: false,
    /** Ignore clicks in a container window, as a cancelled inventory event does. */
    refuseClicks: false,
    /** Close the window just before handling this click in it (1 = the first). */
    closeAtClick: 0,
    /** Someone else acts just before the server handles this click in a window (1 = the first). */
    beforeClick: undefined as undefined | ((click: number) => void),
    eatMs: 1_610,
    /** Refuse to eat: nothing is ever answered. */
    refuseEat: false,
    sleepDelayMs: 0,
    refuseSleep: false,
    wakeDelayMs: 0,
    refuseHoe: false,
    cookMs: 300,
  };
  const player: Stack[] = Array.from({ length: 46 }, (_, slot) => copy(options.inventory?.[slot]));
  const containers = new Map<string, Stack[]>();
  const thrown: Stack[] = [];
  const sent: Array<{ name: string; packet: Packet }> = [];
  let cursor: Stack = null;
  let selected = 0;
  let food = options.food ?? 10;
  let stateId = 0;
  let nextWindow = 0;
  let clicksInWindow = 0;
  let open: { id: number; kind: string; at: string; slots: Stack[]; size: number } | undefined;
  let digging: { at: Pos; since: number } | undefined;
  let eating: ReturnType<typeof setTimeout> | undefined;
  let sleeping = false;

  const world = new Map<string, number>();
  const column = new Chunk({ minY: -64, worldHeight: 384 });
  const setLocal = (at: Pos, state: number) =>
    column.setBlockStateId(new Vec3(((at.x % 16) + 16) % 16, at.y, ((at.z % 16) + 16) % 16), state);
  for (let x = 0; x < 16; x += 1)
    for (let z = 0; z < 16; z += 1) {
      world.set(key({ x, y: 63, z }), stateOf("stone"));
      setLocal({ x, y: 63, z }, stateOf("stone"));
    }
  for (const block of options.blocks ?? []) {
    const state = stateOf(block.name, block.properties);
    world.set(key(block.at), state);
    setLocal(block.at, state);
  }
  const stateAt = (at: Pos) => world.get(key(at)) ?? 0;

  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.setMaxListeners(0);
  const send = (name: string, packet: object, extraMs = 0) =>
    void setTimeout(() => client.emit(name, packet), rules.latencyMs + extraMs);
  const sendBlock = (at: Pos, extraMs = 0) => {
    const packet = { location: new Vec3(at.x, at.y, at.z), type: stateAt(at) };
    send("block_change", packet, extraMs);
  };
  const setBlock = (at: Pos, state: number, extraMs = 0) => {
    world.set(key(at), state);
    sendBlock(at, extraMs);
  };
  const ack = (sequenceId: number) => send("acknowledge_player_digging", { sequenceId });

  // --- windows -----------------------------------------------------------------------------------
  const view = () => {
    if (!open) return { id: 0, get: (s: number) => player[s] ?? null, size: 46, start: 9 };
    const { slots, size } = open;
    return {
      id: open.id,
      size: size + 36,
      start: size,
      get: (s: number) => (s < size ? slots[s] : player[s - size + 9]) ?? null,
    };
  };
  const put = (slot: number, stack: Stack) => {
    if (!open) player[slot] = stack;
    else if (slot < open.size) open.slots[slot] = stack;
    else player[slot - open.size + 9] = stack;
  };
  const all = () => Array.from({ length: view().size }, (_, slot) => copy(view().get(slot)));
  let shown: Stack[] = [];
  const sendAll = (extraMs = 0) => {
    shown = all();
    stateId += 1;
    send(
      "window_items",
      { windowId: view().id, stateId, items: shown.map(toPacket), carriedItem: toPacket(cursor) },
      extraMs,
    );
  };
  const sendChanges = () => {
    all().forEach((stack, slot) => {
      if (same(stack, shown[slot] ?? null)) return;
      shown[slot] = stack;
      stateId += 1;
      send("set_slot", { windowId: view().id, stateId, slot, item: toPacket(stack) });
    });
  };
  const store = (stack: Stack) => {
    if (!stack) return;
    for (let slot = 9; slot < 45 && stack.count > 0; slot += 1) {
      const there = player[slot];
      if (there?.name !== stack.name) continue;
      const moved = Math.min(64 - there.count, stack.count);
      there.count += moved;
      stack.count -= moved;
    }
    for (let slot = 9; slot < 45 && stack.count > 0; slot += 1)
      if (!player[slot]) {
        player[slot] = { ...stack };
        stack.count = 0;
      }
    if (stack.count > 0) thrown.push(stack);
  };
  const gridSize = () => (open ? (GRID[open.kind] ?? 0) : 4);
  const updateResult = () => {
    if (!gridSize()) return;
    const used = Array.from({ length: gridSize() }, (_, i) => view().get(i + 1)).filter(Boolean);
    const names = used.map((stack) => stack!.name);
    let result: Stack = null;
    const cells = Array.from({ length: gridSize() }, (_, i) => Boolean(view().get(i + 1)));
    const width = Math.sqrt(gridSize());
    if (names.length === 1 && names[0]!.endsWith("_planks"))
      result = { name: names[0]!.replace("_planks", "_button"), count: 1 };
    if (names.length === 1 && names[0]!.endsWith("_log"))
      result = { name: names[0]!.replace("_log", "_planks"), count: 4 };
    if (names.length === 2 && names.every((n) => n.endsWith("_planks"))) {
      const first = cells.indexOf(true);
      const gap = cells.lastIndexOf(true) - first;
      if (gap === width) result = { name: "stick", count: 4 };
      if (gap === 1 && first % width < width - 1)
        result = { name: names[0]!.replace("_planks", "_pressure_plate"), count: 1 };
    }
    if (names.length === 4 && names.every((n) => n.endsWith("_planks")))
      result = { name: "crafting_table", count: 1 };
    if (names.length === 8 && names.every((n) => n.endsWith("_planks")))
      result = { name: "chest", count: 1 };
    if (names.length === 5 && names.filter((n) => n.endsWith("_planks")).length === 3)
      result = { name: "wooden_pickaxe", count: 1 };
    put(0, result);
    // Each change in the grid is answered with the result at once, before the click itself is.
    shown[0] = copy(result);
    stateId += 1;
    send("set_slot", { windowId: view().id, stateId, slot: 0, item: toPacket(result) });
  };
  const press = (slot: number, right: boolean) => {
    const there = copy(view().get(slot));
    if (slot === 0 && gridSize()) {
      if (!there || (cursor && cursor.name !== there.name)) return;
      cursor = { name: there.name, count: there.count + (cursor?.count ?? 0) };
      for (let cell = 1; cell <= gridSize(); cell += 1) {
        const stack = copy(view().get(cell));
        if (!stack) continue;
        put(cell, stack.count > 1 ? { ...stack, count: stack.count - 1 } : null);
        updateResult();
      }
    } else if (!cursor) {
      if (!there) return;
      const count = right ? Math.ceil(there.count / 2) : there.count;
      cursor = { name: there.name, count };
      put(slot, there.count > count ? { ...there, count: there.count - count } : null);
    } else if (!there || there.name === cursor.name) {
      const count = Math.min(right ? 1 : cursor.count, 64 - (there?.count ?? 0));
      put(slot, { name: cursor.name, count: (there?.count ?? 0) + count });
      cursor = cursor.count > count ? { ...cursor, count: cursor.count - count } : null;
    } else {
      put(slot, cursor);
      cursor = there;
    }
  };
  const quickMove = (slot: number) => {
    const stack = copy(view().get(slot));
    if (!stack || (open && slot >= open.size)) return;
    put(slot, null);
    store(stack);
  };
  const closeMenu = () => {
    // What is on the cursor or in a crafting grid goes back to the player.
    store(cursor);
    cursor = null;
    if (gridSize())
      for (let cell = 0; cell <= gridSize(); cell += 1) {
        if (cell > 0) store(copy(view().get(cell)));
        put(cell, null);
      }
    open = undefined;
    shown = [];
  };
  const closeFromServer = () => {
    if (!open) return;
    send("close_window", { windowId: open.id });
    closeMenu();
    sendAll();
  };
  const openMenu = (kind: string, at: string) => {
    const menu = MENU[kind]!;
    nextWindow = (nextWindow % 100) + 1;
    const slots = containers.get(at) ?? (Array.from({ length: menu.size }, () => null) as Stack[]);
    if (kind !== "crafting_table") containers.set(at, slots);
    open = { id: nextWindow, kind, at, slots, size: menu.size };
    clicksInWindow = 0;
    send("open_window", {
      windowId: open.id,
      inventoryType: registry.windowsByName?.[menu.type]?.id ?? menu.type,
      windowTitle: { type: "string", value: "Window" },
    });
    sendAll();
  };
  const click = (packet: Packet) => {
    if (packet.windowId !== view().id) return;
    if (open && packet.slot !== -999) {
      clicksInWindow += 1;
      rules.beforeClick?.(clicksInWindow);
      if (clicksInWindow === rules.closeAtClick) {
        closeFromServer();
        return;
      }
    }
    const old = packet.stateId !== stateId;
    if (open && rules.refuseClicks) {
      sendAll();
      return;
    }
    const took = packet.slot === 0 && gridSize() > 0 && Boolean(view().get(0));
    if (packet.slot === -999) {
      if (packet.mode === 0 && cursor) {
        const count = packet.mouseButton === 1 ? 1 : cursor.count;
        thrown.push({ name: cursor.name, count });
        cursor = cursor.count > count ? { ...cursor, count: cursor.count - count } : null;
      }
    } else {
      if (packet.mode === 1) quickMove(packet.slot);
      else press(packet.slot, packet.mouseButton === 1);
      if (packet.slot > 0 && packet.slot <= gridSize()) updateResult();
    }
    for (const { location, item } of packet.changedSlots) shown[location] = fromPacket(item);
    // Paper sends everything again after a craft, for plugins with recipes of their own.
    if (took) sendAll();
    if (old) sendAll();
    else sendChanges();
    if (open?.kind === "furnace" && !cooking) cook(open.at);
  };
  let cooking: ReturnType<typeof setTimeout> | undefined;
  /** Turns raw_iron into iron_ingot, one unit of fuel for the lot. */
  const cook = (at: string) => {
    const slots = containers.get(at)!;
    if (slots[0]?.name !== "raw_iron" || (!slots[1] && !slots[2])) return;
    const fuel = slots[1];
    if (!slots[2] && fuel) {
      slots[1] = fuel.count > 1 ? { ...fuel, count: fuel.count - 1 } : null;
      // The furnace is lit: time left, time in all, and a tick later the time left again.
      const windowId = open?.id;
      send("craft_progress_bar", { windowId, property: 0, value: 1600 });
      send("craft_progress_bar", { windowId, property: 1, value: 1600 });
      send("craft_progress_bar", { windowId, property: 0, value: 1599 }, 50);
    }
    cooking = setTimeout(() => {
      cooking = undefined;
      const raw = slots[0];
      if (!raw) return;
      slots[0] = raw.count > 1 ? { ...raw, count: raw.count - 1 } : null;
      slots[2] = { name: "iron_ingot", count: (slots[2]?.count ?? 0) + 1 };
      if (open?.at === at) sendChanges();
      cook(at);
    }, rules.cookMs);
  };

  // --- hands --------------------------------------------------------------------------------------
  const held = () => player[36 + selected] ?? null;
  const useUp = () => {
    const stack = held();
    if (stack)
      player[36 + selected] = stack.count > 1 ? { ...stack, count: stack.count - 1 } : null;
    sendAll();
  };
  const digMs = (at: Pos) => {
    const block = Block.fromStateId(stateAt(at), 0);
    const tool = held() ? registry.itemsByName[held()!.name].id : null;
    return block.digTime(tool, false, false, false, [], {}) * rules.digFactor;
  };
  const breakBlock = (at: Pos) => setBlock(at, 0);
  /** Everyone near but the one who broke it is told of the break, just before the block changes. */
  const breakByOther = (at: Pos) => {
    const location = new Vec3(at.x, at.y, at.z);
    send("world_event", { effectId: 2001, location, data: stateAt(at), global: false });
    breakBlock(at);
  };
  const dig = (packet: Packet) => {
    const at = packet.location as Pos;
    if (packet.status === 0) {
      digging = { at, since: Date.now() };
      if (!rules.refuseDig && digMs(at) === 0) breakBlock(at);
      ack(packet.sequence);
    } else if (packet.status === 1) digging = undefined;
    else if (packet.status === 2) {
      const started = digging?.since ?? Date.now();
      digging = undefined;
      if (rules.refuseDig === "corrected") sendBlock(at);
      if (!rules.refuseDig && stateAt(at)) {
        const needs = digMs(at);
        const spent = Date.now() - started;
        if (spent >= needs * 0.7) breakBlock(at);
        else
          setTimeout(() => {
            if (stateAt(at)) breakBlock(at);
          }, needs - spent);
      }
      ack(packet.sequence);
    }
  };
  const FACES = [
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1],
    [-1, 0, 0],
    [1, 0, 0],
  ];
  const useOn = (packet: Packet) => {
    const at = packet.location as Pos;
    const target = nameOf(stateAt(at));
    const item = held()?.name;
    const [dx, dy, dz] = FACES[packet.direction]!;
    const dest = { x: at.x + dx!, y: at.y + dy!, z: at.z + dz! };
    if (MENU[target]) {
      if (!rules.ignoreOpen) setTimeout(() => openMenu(target, key(at)), rules.openDelayMs);
    } else if (target.endsWith("_bed")) {
      const occupied = Block.fromStateId(stateAt(at), 0).getProperties().occupied;
      if (!rules.refuseSleep && String(occupied) !== "true")
        setTimeout(() => {
          sleeping = true;
          send("entity_metadata", {
            entityId: 1,
            metadata: [{ key: 6, type: "pose", value: 2 }],
          });
        }, rules.sleepDelayMs);
    } else if (item?.endsWith("_hoe")) {
      if (!rules.refuseHoe) setBlock(at, stateOf("farmland"), rules.placeDelayMs);
      else sendBlock(at);
    } else {
      const block =
        item === "wheat_seeds" ? "wheat" : item && registry.blocksByName[item] ? item : undefined;
      const allowed = block && !rules.refusePlace && stateAt(dest) === 0;
      if (allowed) {
        if (block.endsWith("_door")) {
          const facing = { facing: "north", open: false, powered: false, hinge: "left" };
          setBlock(dest, stateOf(block, { ...facing, half: "lower" }), rules.placeDelayMs);
          setBlock(
            { ...dest, y: dest.y + 1 },
            stateOf(block, { ...facing, half: "upper" }),
            rules.placeDelayMs + rules.secondHalfDelayMs,
          );
        } else if (block.endsWith("_bed")) {
          const facing = { facing: "north", occupied: false };
          setBlock(dest, stateOf(block, { ...facing, part: "foot" }), rules.placeDelayMs);
          setBlock(
            { ...dest, z: dest.z - 1 },
            stateOf(block, { ...facing, part: "head" }),
            rules.placeDelayMs + rules.secondHalfDelayMs,
          );
        } else setBlock(dest, stateOf(block), rules.placeDelayMs);
        useUp();
      }
      sendBlock(at, rules.placeDelayMs);
      if (!allowed) sendBlock(dest, rules.placeDelayMs);
    }
    ack(packet.sequence);
  };
  const stopEating = () => {
    clearTimeout(eating);
    eating = undefined;
  };
  const useItem = () => {
    if (rules.refuseEat || !held() || !registry.foodsByName[held()!.name]) return;
    stopEating();
    eating = setTimeout(() => {
      eating = undefined;
      food = Math.min(20, food + 5);
      send("entity_status", { entityId: 1, entityStatus: 9 });
      send("update_health", { health: 20, food, foodSaturation: 1 });
      useUp();
    }, rules.eatMs);
  };

  const handlers: Record<string, (packet: Packet) => void> = {
    window_click: click,
    close_window: (packet) => {
      if (open && packet.windowId === open.id) {
        closeMenu();
        sendAll();
      } else if (!open && packet.windowId === 0) {
        closeMenu();
        sendAll();
      }
    },
    block_dig: dig,
    block_place: useOn,
    use_item: useItem,
    held_item_slot: (packet) => {
      if (packet.slotId !== selected) stopEating();
      selected = packet.slotId;
    },
    entity_action: (packet) => {
      if (packet.actionId !== "stop_sleeping" || !sleeping) return;
      setTimeout(() => {
        sleeping = false;
        send("animation", { entityId: 1, animation: 2 });
      }, rules.wakeDelayMs);
    },
  };
  Object.assign(client, {
    version: VERSION,
    username: "Tester",
    uuid: "00000000-0000-0000-0000-000000000000",
    state: "play",
    write: (name: string, packet: Packet) => {
      sent.push({ name, packet });
      const handler = handlers[name];
      if (!handler) return;
      const due = Date.now() + rules.latencyMs;
      const tick = rules.tickMs ? Math.ceil(due / rules.tickMs) * rules.tickMs : due;
      setTimeout(() => handler(packet), tick - Date.now());
    },
    writeChannel: () => undefined,
    registerChannel: () => undefined,
    unregisterChannel: () => undefined,
    end: () => undefined,
  });

  // Connected by MinecraftBody, so the bot is set up and patched exactly as a citizen's is.
  const lockDir = mkdtempSync(join(tmpdir(), "civ-paper-"));
  const body = new MinecraftBody({
    username: "Tester",
    config: loadConfig({}),
    lockDir,
    allowRespawn: true,
  });
  const createBot = mineflayer.createBot;
  let bot!: Bot;
  mineflayer.createBot = (given) =>
    (bot = createBot({
      ...given,
      client: client as never,
      version: VERSION,
      physicsEnabled: false,
    }));
  const connected = body.connect();
  mineflayer.createBot = createBot;
  bot.setMaxListeners(0);
  await new Promise<void>((resolve) =>
    bot.once("inject_allowed", () => void setTimeout(resolve, 0)),
  );
  const login = registry.loginPacket ?? require("minecraft-data")(VERSION).loginPacket;
  client.emit("registry_data", login.dimensionCodec["minecraft:dimension_type"]);
  client.emit("login", { ...login, dimensionCodec: undefined });
  bot.world.setColumn(0, 0, column);
  bot.entity.position = new Vec3(8.5, 64, 8.5);
  bot.entity.onGround = true;
  // Turning the head takes physics ticks, which are off here.
  bot.lookAt = async () => undefined;
  client.emit("update_time", {
    age: [0, 0],
    time: [0, options.timeOfDay ?? 1_000],
    tickDayTime: true,
  });
  client.emit("held_item_slot", { slot: 0 });
  client.emit("update_health", { health: 20, food, foodSaturation: 1 });
  await connected;
  sendAll();
  await new Promise((resolve) => setTimeout(resolve, rules.latencyMs + 20));

  const count = (stacks: Stack[]) => {
    const bag: Record<string, number> = {};
    for (const stack of stacks) if (stack) bag[stack.name] = (bag[stack.name] ?? 0) + stack.count;
    return bag;
  };
  const unreachable = { mark: () => undefined, markEscalating: () => undefined, has: () => false };
  const ctx = {
    bot,
    body: {
      unreachable,
      nearbyEntities: () => [],
      position: () => bot.entity.position,
    },
  } as unknown as SkillContext;

  return {
    ctx,
    bot,
    client,
    rules,
    thrown,
    sent,
    /** What the server holds in the player's inventory, by item. */
    held: () => count(player.slice(9, 45)),
    /** What the client believes it holds. */
    believed: () =>
      count(
        bot.inventory.slots.slice(9, 45).map((s) => (s ? { name: s.name, count: s.count } : null)),
      ),
    chest: (at: Pos) => count(containers.get(key(at)) ?? []),
    /** Someone else changes what is inside, also while the citizen has it open. */
    fill: (at: Pos, slots: Record<number, { name: string; count: number }>) => {
      const inside = containers.get(key(at)) ?? [];
      containers.set(key(at), inside);
      for (let slot = 0; slot < 27; slot += 1) inside[slot] = copy(slots[slot]);
      if (open?.at === key(at)) sendChanges();
    },
    block: (at: Pos) => nameOf(stateAt(at)),
    breakByOther,
    setBlock: (at: Pos, name: string, properties?: Record<string, unknown>) =>
      setBlock(at, stateOf(name, properties)),
    /** An item from the ground, also while a window is open. */
    pickUp: (stack: NonNullable<Stack>) => {
      store({ ...stack });
      sendChanges();
    },
    give: (slot: number, stack: Stack) => {
      player[slot] = copy(stack);
      sendAll();
    },
    stranded: () =>
      [cursor, ...(open ? [] : player.slice(1, 5))].filter((stack): stack is NonNullable<Stack> =>
        Boolean(stack),
      ),
    windowOpen: () => Boolean(open),
    closeFromServer,
    asleep: () => sleeping,
    food: () => food,
    settle: (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms)),
    stop: async () => {
      stopEating();
      clearTimeout(cooking);
      await body.disconnect();
      bot.removeAllListeners();
      client.removeAllListeners();
      rmSync(lockDir, { recursive: true, force: true });
    },
  };
}
