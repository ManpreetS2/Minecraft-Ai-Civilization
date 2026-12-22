/**
 * Hard cases for chest deposit and withdraw. The fake chest follows Mineflayer's transfer: it picks
 * up the whole source stack, puts down what fits, throws "destination full" with the rest still on
 * the cursor, and stays open until close(). The server returns a cursor left at close only later.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { EventBus } from "@civ/shared";
import { depositItem, withdrawItem } from "./inventory-service.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

const at = { x: 1, y: 64, z: 0 };
type Stack = { name: string; type: number; count: number; slot: number; metadata: null };

function setup(options: {
  held?: Array<{ name: string; count: number }>;
  stored?: number;
  /** Units of oak_log the chest (deposit) or the citizen (withdraw) still has room for. */
  room?: number;
  /** Throw this after `room` units have moved. */
  error?: string;
  ignore?: boolean;
}) {
  const fx = createMineflayerCraftFixture({ inventory: options.held ?? [] });
  setNavigationBackend(fx.nav);
  fx.world.set(`${at.x},${at.y},${at.z}`, "chest");
  const id = fx.bot.registry.itemsByName.oak_log!.id;
  const items = fx.items as unknown as Stack[];
  const slots = fx.bot.inventory.slots as unknown as Array<Stack | null>;
  const chest = { stored: options.stored ?? 0, open: false, opened: 0 };
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const bus = new EventBus();
  bus.on((event) => events.push(event));
  fx.ctx.events = bus;

  const change = (by: number) => {
    let stack = items.find((s) => s.name === "oak_log");
    if (!stack) {
      stack = { name: "oak_log", type: id, count: 0, slot: 20, metadata: null };
      items.push(stack);
      slots[stack.slot] = stack;
    }
    stack.count += by;
    if (stack.count <= 0) {
      items.splice(items.indexOf(stack), 1);
      slots[stack.slot] = null;
    }
  };
  const window = {
    open: false,
    inventoryStart: 27,
    slots: Array.from({ length: 63 }, () => null) as unknown[],
    selectedItem: null as { name: string; count: number; to: "citizen" | "chest" } | null,
  };
  const giveBack = (cursor: NonNullable<typeof window.selectedItem>) => {
    if (cursor.to === "citizen") change(cursor.count);
    else chest.stored += cursor.count;
  };
  const move = async (count: number, toChest: boolean) => {
    if (options.ignore) return;
    const moved = Math.min(count, options.room ?? count);
    // The whole stack leaves its slot; what was not asked for goes straight back.
    const source = toChest ? held() : chest.stored;
    if (toChest) change(-source);
    else chest.stored = 0;
    if (toChest) chest.stored += moved;
    else change(moved);
    const back = source - count;
    if (back > 0) giveBack({ name: "oak_log", count: back, to: toChest ? "citizen" : "chest" });
    if (moved < count) {
      window.selectedItem = {
        name: "oak_log",
        count: count - moved,
        to: toChest ? "citizen" : "chest",
      };
      throw new Error("destination full");
    }
    if (options.error) throw new Error(options.error);
  };
  Object.assign(fx.bot, {
    async openContainer() {
      chest.open = true;
      chest.opened += 1;
      Object.assign(fx.bot, { currentWindow: window });
      return Object.assign(window, {
        containerItems: () =>
          chest.stored > 0 ? [{ name: "oak_log", type: id, count: chest.stored }] : [],
        deposit: (_type: number, _meta: null, count: number) => move(count, true),
        withdraw: (_type: number, _meta: null, count: number) => move(count, false),
        close: () => {
          chest.open = false;
          Object.assign(fx.bot, { currentWindow: null });
          const cursor = window.selectedItem;
          window.selectedItem = null;
          if (cursor) setTimeout(() => giveBack(cursor), 200);
        },
      });
    },
    async clickWindow() {
      if (window.selectedItem) giveBack(window.selectedItem);
      window.selectedItem = null;
    },
  });
  const held = () => fx.count("oak_log");
  return { fx, chest, held, events };
}

const logs = (count: number) => [{ name: "oak_log", count }];

describe("chest deposit", () => {
  it("moves the items and closes the chest", async () => {
    const t = setup({ held: logs(10) });
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: true, data: { deposited: 10 } });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([0, 10, false]);
  });

  it("fails cleanly and closes a full chest", async () => {
    const t = setup({ held: logs(10), room: 0 });
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result.success).toBe(false);
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([10, 0, false]);
    expect(t.events).toEqual([]);
  }, 15_000);

  it("reports what did move when only part fits", async () => {
    const t = setup({ held: logs(10), room: 4 });
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: true, data: { deposited: 4, citizenAfter: 6 } });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([6, 4, false]);
    expect(t.events).toMatchObject([{ type: "ItemDeposited", payload: { count: 4 } }]);
  });

  it("records the items moved before the window failed", async () => {
    const t = setup({ held: logs(10), error: "Event updateSlot did not fire" });
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: true, data: { deposited: 10 } });
    expect(t.chest.open).toBe(false);
  });

  it("says nothing moved when the server ignores it", async () => {
    const t = setup({ held: logs(10), ignore: true });
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "DEPOSIT_FAILED" });
    expect([t.held(), t.chest.open]).toEqual([10, false]);
  }, 15_000);

  it("moves nothing when access ends while the chest is opening", async () => {
    const t = setup({ held: logs(10) });
    let checks = 0;
    t.fx.ctx.authorizeContainer = () => (checks += 1) === 1;
    const result = await depositItem(t.fx.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "ACCESS_DENIED" });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([10, 0, false]);
  });
});

describe("a transfer that threw and moved nothing", () => {
  it.each(["deposit", "withdraw"] as const)(
    "stops waiting on %s when aborted",
    async (kind) => {
      const t = setup(kind === "deposit" ? { held: logs(10), room: 0 } : { stored: 10, room: 0 });
      const abort = new AbortController();
      t.fx.ctx.signal = abort.signal;
      setTimeout(() => abort.abort(), 150);
      const started = Date.now();
      const transfer = kind === "deposit" ? depositItem : withdrawItem;
      const result = await transfer(t.fx.ctx, "oak_log", 6, at);
      expect(result.success).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(t.chest.open).toBe(false);
    },
    15_000,
  );
});

describe("chest withdraw", () => {
  it("moves the items and closes the chest", async () => {
    const t = setup({ stored: 10 });
    const result = await withdrawItem(t.fx.ctx, "oak_log", 6, at);
    expect(result).toMatchObject({ success: true, data: { count: 6 } });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([6, 4, false]);
  });

  it("reports what did arrive when the transfer stops partway", async () => {
    const t = setup({ stored: 10, room: 3 });
    const result = await withdrawItem(t.fx.ctx, "oak_log", 6, at);
    expect(result).toMatchObject({ success: true, data: { count: 3, containerAfter: 7 } });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([3, 7, false]);
    expect(t.events).toMatchObject([{ type: "ItemWithdrawn", payload: { count: 3 } }]);
  });

  it("closes the chest when nothing could be taken", async () => {
    const t = setup({ stored: 10, room: 0 });
    const result = await withdrawItem(t.fx.ctx, "oak_log", 6, at);
    expect(result).toMatchObject({ success: false, code: "WITHDRAW_FAILED" });
    expect([t.held(), t.chest.stored, t.chest.open]).toEqual([0, 10, false]);
  }, 15_000);

  it("does not open a chest that is gone", async () => {
    const t = setup({ stored: 10 });
    t.fx.world.delete(`${at.x},${at.y},${at.z}`);
    const result = await withdrawItem(t.fx.ctx, "oak_log", 6, at);
    expect(result).toMatchObject({ success: false, code: "CONTAINER_NOT_FOUND" });
    expect(t.chest.opened).toBe(0);
  });
});
