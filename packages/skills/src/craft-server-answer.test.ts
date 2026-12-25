/**
 * Crafting while the server's pictures of the inventory lag behind the clicks, as in the body course's
 * hand_craft station on Paper 1.21.11 (#81): Mineflayer's own bot against a model of the server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { craftItem } from "./inventory.js";
import { createPaperServer, standStill, walkAgain } from "./testing/paper-server.js";

const table = { x: 9, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;

/** A server that handles clicks once per tick, close by. */
async function start(inventory: Record<number, { name: string; count: number }>) {
  server = await createPaperServer({
    latencyMs: 2,
    inventory,
    blocks: [{ at: table, name: "crafting_table" }],
  });
  server.rules.tickMs = 50;
}
async function expectHeld(held: Record<string, number>) {
  await server.settle(300);
  expect(server.held()).toEqual(held);
  expect(server.believed()).toEqual(held);
  expect([server.thrown, server.stranded()]).toEqual([[], []]);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  standStill();
});
afterEach(async () => {
  await server.stop();
  walkAgain();
  vi.restoreAllMocks();
});

describe("crafting on a server that answers once per tick", () => {
  it("makes all 20 crafts of the hand_craft station, and nothing else", async () => {
    await start({ 36: { name: "oak_log", count: 10 } });
    const failed: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const item = i % 2 ? "oak_planks" : "stick";
      const result = await craftItem(server.ctx, item, 4);
      if (!result.success) failed.push(`#${i} ${item} ${result.error}`);
    }
    expect(failed).toEqual([]);
    await expectHeld({ oak_planks: 20, stick: 40 });
  }, 90_000);

  it("crafts at a table", async () => {
    await start({ 36: { name: "oak_planks", count: 19 } });
    for (let i = 0; i < 2; i += 1)
      expect(await craftItem(server.ctx, "chest", 1, table)).toMatchObject({ success: true });
    await expectHeld({ oak_planks: 3, chest: 2 });
  }, 30_000);

  it("keeps count when items are picked up in the middle", async () => {
    await start({ 36: { name: "oak_planks", count: 10 } });
    const pickUp = setInterval(() => {
      const there = server.held().dirt ?? 0;
      if (there < 5) server.give(37, { name: "dirt", count: there + 1 });
    }, 60);
    const result = await craftItem(server.ctx, "stick", 12);
    clearInterval(pickUp);
    expect(result).toMatchObject({ success: true, data: { count: 12 } });
    await expectHeld({ oak_planks: 4, stick: 12, dirt: 5 });
  }, 30_000);

  it("tells of a death in the middle of a hand craft", async () => {
    await start({ 36: { name: "oak_planks", count: 10 } });
    const watch = setInterval(() => {
      if (!server.sent.some((p) => p.name === "window_click" && p.packet.slot === 1)) return;
      clearInterval(watch);
      for (const slot of [1, 3, 36]) server.give(slot, null);
      server.client.emit("update_health", { health: 0, food: 20, foodSaturation: 5 });
      server.client.emit("update_health", { health: 20, food: 20, foodSaturation: 5 });
    }, 5);
    const result = await craftItem(server.ctx, "stick", 4);
    clearInterval(watch);
    expect(result).toMatchObject({
      success: false,
      error: "Couldn't craft stick: The citizen died meanwhile",
    });
  }, 30_000);

  it.each([{ at: undefined }, { at: table }])(
    "puts everything back when stopped halfway ($at)",
    async ({ at }) => {
      await start({ 36: { name: "oak_planks", count: 10 } });
      const abort = new AbortController();
      server.ctx.signal = abort.signal;
      const placed = setInterval(() => {
        // In the grid, but not crafted yet.
        const clicks = server.sent.filter((p) => p.name === "window_click" && p.packet.slot === 1);
        if (clicks.length) abort.abort();
      }, 5);
      const result = await craftItem(server.ctx, at ? "chest" : "stick", 1, at);
      clearInterval(placed);
      expect(result.success).toBe(false);
      await expectHeld({ oak_planks: 10 });
    },
    30_000,
  );

  it.each([
    [1, 5],
    [1, 15],
    [1, 30],
    [3, 52],
    [3, 58],
    [4, 30],
    [4, 58],
  ])(
    "loses nothing when stopped before click %i is answered, %i ms after it",
    async (nth, late) => {
      await start({ 36: { name: "oak_planks", count: 10 } });
      const abort = new AbortController();
      server.ctx.signal = abort.signal;
      const client = server.client as unknown as { write: (name: string, data: unknown) => void };
      const { write } = client;
      let clicks = 0;
      client.write = (name, data) => {
        write(name, data);
        // The no-op click that asks for the whole window has no slot of its own.
        if (name === "window_click" && (data as { slot: number }).slot >= 0 && ++clicks === nth)
          setTimeout(() => abort.abort(), late);
      };
      await craftItem(server.ctx, "stick", 1);
      expect(clicks).toBeGreaterThanOrEqual(nth);
      await server.settle(300);
      const { oak_planks = 0, stick = 0 } = server.held();
      expect([oak_planks + stick / 2, server.stranded(), server.thrown]).toEqual([10, [], []]);
    },
    30_000,
  );

  it("stops soon although the server has gone quiet", async () => {
    await start({ 36: { name: "oak_planks", count: 10 } });
    const abort = new AbortController();
    server.ctx.signal = abort.signal;
    const client = server.client as unknown as { write: (name: string, data: unknown) => void };
    const { write } = client;
    let stopped = 0;
    client.write = (name, data) => {
      if (stopped) return;
      write(name, data);
      if (name !== "window_click" || (data as { slot: number }).slot !== 1) return;
      stopped = Date.now();
      server.client.emit = () => true;
      abort.abort();
    };
    const result = await craftItem(server.ctx, "stick", 1);
    expect(result.success).toBe(false);
    expect(Date.now() - stopped).toBeLessThan(3_500);
  }, 30_000);

  describe("when the inventory is suddenly full", () => {
    const dirt = { name: "dirt", count: 64 };
    /** Everything but the ingredients' own slot is taken; that one is filled once `full()`. */
    const fillWhen = async (full: () => boolean) => {
      const inventory: Record<number, { name: string; count: number }> = {};
      for (let slot = 9; slot < 45; slot += 1) inventory[slot] = dirt;
      inventory[36] = { name: "oak_planks", count: 8 };
      await start(inventory);
      const watch = setInterval(() => {
        if (!full()) return;
        clearInterval(watch);
        server.give(36, dirt);
      }, 1);
      const result = await craftItem(server.ctx, "chest", 1, table);
      clearInterval(watch);
      await server.settle(300);
      return result;
    };
    const clicked = (slot: number) =>
      server.sent.some((p) => p.name === "window_click" && p.packet.slot === slot);

    it("says that the crafted chest fell to the ground", async () => {
      const result = await fillWhen(() => clicked(0));
      expect(server.thrown).toEqual([{ name: "chest", count: 1 }]);
      expect(result).toMatchObject({
        success: false,
        code: "INVENTORY_FULL",
        error: "Couldn't craft chest: no room for 1 chest, which fell to the ground",
      });
    });

    it("says so of the planks, and does not make a chest it cannot keep", async () => {
      const result = await fillWhen(() => clicked(9));
      expect(server.thrown).toEqual(Array(8).fill({ name: "oak_planks", count: 1 }));
      expect(result).toMatchObject({
        success: false,
        code: "INVENTORY_FULL",
        error: "Couldn't craft chest: no room for 8 oak_planks, which fell to the ground",
      });
    });

    it("gives the planks back when only the chest has no room", async () => {
      const inventory: Record<number, { name: string; count: number }> = {};
      for (let slot = 9; slot < 45; slot += 1) inventory[slot] = dirt;
      inventory[36] = { name: "oak_planks", count: 8 };
      await start(inventory);
      const watch = setInterval(() => {
        if (!clicked(9)) return;
        clearInterval(watch);
        server.give(36, { name: "oak_planks", count: 20 });
      }, 1);
      const result = await craftItem(server.ctx, "chest", 1, table);
      clearInterval(watch);
      expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
      await server.settle(300);
      expect([server.held().oak_planks, server.thrown]).toEqual([28, []]);
    });
  });
});
