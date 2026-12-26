/**
 * Crafting one confirmed click at a time.
 *
 * Mineflayer shows at once what a click should have done and goes on. Paper answers a click a tick
 * later, often with the whole inventory as it was before the next click, and once more after each
 * craft. Such an old picture put planks back on the cursor in Mineflayer's eyes, and its next click
 * then picked up again what lay there: crafts failed, and a single plank left in the grid became a
 * button. Here every click waits until the server has shown what it did, and only the item that was
 * asked for is taken.
 */
import type { SkillContext } from "./context.js";

type Bot = SkillContext["bot"];
type Stack = { type: number; name: string; count: number; stackSize?: number } | null | undefined;
export type ClickWindow = { id: number; slots: Stack[]; selectedItem?: Stack };
type Clicker = {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
  clickWindow(slot: number, button: number, mode: number): Promise<void>;
  _syncWindow(window: unknown): Promise<void>;
};
type Layout = {
  result?: { id?: number };
  inShape?: Array<Array<{ id: number } | null | undefined>>;
  ingredients?: Array<{ id: number; count?: number }>;
};

/** Longest wait for the server's answer to one click. */
const ANSWER_MS = 4_000;
/** With no answer of its own, a click was ignored once the server has been asked this often. */
const ASK_AGAIN_MS = 1_000;

/** After a stop, all answers together may take this long; the citizen may have to flee. */
const STOPPED_MS = 1_000;

/** How long clicks may still wait. */
export type Patience = {
  /** The window is gone, or the citizen died: no answer comes any more. */
  lost: () => boolean;
  /** Clicking ends at this time. */
  until: () => number;
};

/** Without an end until `signal` stops the craft, and then only for as long as putting things back takes. */
export function patienceFor(signal: AbortSignal | undefined): Patience["until"] {
  let end: number | undefined;
  return () => {
    if (signal?.aborted) end ??= Date.now() + STOPPED_MS;
    return end ?? Infinity;
  };
}

/** What did not fit back into the inventory. */
export class NoRoomError extends Error {}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether this bot talks to a server that can be asked for the whole window. */
export function canConfirmClicks(bot: Bot): boolean {
  const live = bot as unknown as Partial<Clicker> & { _client?: unknown };
  return Boolean(live._client && live.on && live.clickWindow && live._syncWindow);
}

const sameStack = (a: Stack, b: Stack) => a?.type === b?.type && a?.count === b?.count;
const copyOf = (stack: Stack): Stack => (stack ? { ...stack } : null);

/**
 * Click a slot and wait for the server's own picture of it. Each click made here changes what is on
 * the cursor, so a picture with the cursor as before is an older one. False when the server did
 * nothing with it. An interruption does not end the wait at once: the answer to a click already sent is
 * still needed, or what is put back next is worked out from an old picture.
 */
export async function confirmedClick(
  bot: Bot,
  window: ClickWindow,
  slot: number,
  button: 0 | 1,
  patience: Patience,
): Promise<boolean> {
  const { lost, until } = patience;
  if (lost() || Date.now() >= until()) return false;
  const live = bot as unknown as Clicker;
  const before = copyOf(window.selectedItem);
  let answered = false;
  const seen = () => {
    if (!sameStack(window.selectedItem, before)) answered = true;
  };
  // Its own promise is not used: a missing answer is dealt with below.
  const ask = () => void live._syncWindow(window).catch(() => undefined);
  const event = `setWindowItems:${window.id}`;
  live.on(event, seen);
  try {
    const clicking = live.clickWindow(slot, button, 0).catch(() => undefined);
    // Mineflayer holds back a click on the hotbar just after digging. In the grid it waits by itself.
    if (slot >= 9) await Promise.race([clicking, wait(ASK_AGAIN_MS)]);
    ask();
    const started = Date.now();
    let asked = started;
    while (!answered && !lost() && Date.now() < Math.min(started + ANSWER_MS, until())) {
      await wait(5);
      if (Date.now() - asked < ASK_AGAIN_MS) continue;
      asked = Date.now();
      ask();
    }
    return answered;
  } finally {
    live.removeListener(event, seen);
  }
}

/** The grid cells to fill, each with the item it needs. */
function cellsOf(recipe: Layout, width: number): Array<{ slot: number; id: number }> {
  const cells: Array<{ slot: number; id: number }> = [];
  recipe.inShape?.forEach((row, y) =>
    row.forEach((cell, x) => {
      if (cell && cell.id >= 0) cells.push({ slot: 1 + x + width * y, id: cell.id });
    }),
  );
  const free = Array.from({ length: width * width }, (_, i) => i + 1).filter(
    (slot) => !cells.some((cell) => cell.slot === slot),
  );
  for (const { id, count } of recipe.ingredients ?? [])
    for (let i = 0; i < Math.abs(count ?? 1); i += 1) {
      const slot = free.shift();
      if (slot === undefined) throw new Error("the recipe does not fit the crafting grid");
      cells.push({ slot, id });
    }
  return cells;
}

const storageOf = (width: number) => Array.from({ length: 36 }, (_, i) => width * width + 1 + i);
/** The player's own window has its armour slots between the grid and the storage. */
const storage = (width: number) => (width === 2 ? storageOf(2).map((s) => s + 4) : storageOf(3));

function placeFor(window: ClickWindow, width: number, held: NonNullable<Stack>) {
  const slots = storage(width);
  return (
    slots.find((slot) => {
      const there = window.slots[slot];
      return there?.type === held.type && there.count < (there.stackSize ?? 64);
    }) ?? slots.find((slot) => !window.slots[slot])
  );
}

/** How many of `held` the inventory still takes. */
function roomFor(window: ClickWindow, width: number, held: NonNullable<Stack>): number {
  const size = held.stackSize ?? 64;
  return storage(width).reduce((room, slot) => {
    const there = window.slots[slot];
    if (!there) return room + size;
    return there.type === held.type ? room + Math.max(0, size - there.count) : room;
  }, 0);
}

/** What lies on the cursor and in the grid and fits nowhere, like "8 oak_planks"; empty when all fits. */
export function withoutRoom(window: ClickWindow, width: number): string {
  const left = new Map<string, { stack: NonNullable<Stack>; count: number }>();
  const grid = window.slots.slice(1, width * width + 1);
  for (const stack of [window.selectedItem, ...grid]) {
    if (!stack) continue;
    const count = (left.get(stack.name)?.count ?? 0) + stack.count;
    left.set(stack.name, { stack, count });
  }
  return [...left.values()]
    .map(({ stack, count }) => ({ name: stack.name, over: count - roomFor(window, width, stack) }))
    .filter(({ over }) => over > 0)
    .map(({ name, over }) => `${over} ${name}`)
    .join(" and ");
}

/** Put what is on the cursor into the inventory. Nothing is ever thrown. */
async function putDown(bot: Bot, window: ClickWindow, width: number, patience: Patience) {
  while (window.selectedItem) {
    const slot = placeFor(window, width, window.selectedItem);
    if (slot === undefined || !(await confirmedClick(bot, window, slot, 0, patience))) return false;
  }
  return true;
}

/** Put the cursor and the crafting grid back into the inventory, as far as there is room. */
export async function clearGrid(
  bot: Bot,
  window: ClickWindow,
  width: number,
  patience: Patience,
): Promise<boolean> {
  if (!(await putDown(bot, window, width, patience))) return false;
  for (let slot = 1; slot <= width * width; slot += 1) {
    const there = window.slots[slot];
    if (!there) continue;
    if (placeFor(window, width, there) === undefined) return false;
    if (!(await confirmedClick(bot, window, slot, 0, patience))) return false;
    if (!(await putDown(bot, window, width, patience))) return false;
  }
  return true;
}

/**
 * Craft in the open window (width 3) or in the player's own grid (width 2). Throws the reason when
 * it cannot go on; what is then in the grid or on the cursor is for the caller to clear.
 */
export async function craftByClicks(
  bot: Bot,
  window: ClickWindow,
  width: 2 | 3,
  recipe: Layout,
  crafts: number,
  stop: () => string | undefined,
  patience: Patience,
): Promise<void> {
  const click = async (slot: number, button: 0 | 1) => {
    const why = stop();
    if (why) throw new Error(why);
    if (await confirmedClick(bot, window, slot, button, patience)) return;
    throw new Error(stop() ?? "the server did not answer a click in the crafting grid");
  };
  const stow = async () => {
    while (window.selectedItem) {
      const slot = placeFor(window, width, window.selectedItem);
      if (slot === undefined) throw new Error("no room to put the items back");
      await click(slot, 0);
    }
  };
  for (let done = 0; done < crafts; done += 1) {
    if (!(await clearGrid(bot, window, width, patience)))
      throw new Error(stop() ?? "the crafting grid could not be cleared");
    for (const { slot, id } of cellsOf(recipe, width)) {
      if (window.selectedItem && window.selectedItem.type !== id) await stow();
      if (!window.selectedItem) {
        const source = storage(width).find((from) => window.slots[from]?.type === id);
        if (source === undefined) throw new Error("missing ingredient");
        await click(source, 0);
      }
      await click(slot, 1);
    }
    await stow();
    const offered = window.slots[0];
    if (!offered || offered.type !== recipe.result?.id)
      throw new Error(
        `the grid offers ${offered ? offered.name.replaceAll("_", " ") : "nothing"} instead`,
      );
    // Something can have been picked up since the craft began.
    if (roomFor(window, width, offered) < offered.count)
      throw new NoRoomError(`no room for ${offered.count} ${offered.name}, so it was not made`);
    await click(0, 0);
    await stow();
  }
}
