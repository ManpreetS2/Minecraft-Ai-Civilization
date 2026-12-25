/** Chests, tables and furnaces whose window is late, refused or closed: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { craftItem } from "./inventory.js";
import { depositItem, withdrawItem } from "./inventory-service.js";
import { smeltItem } from "./furnace.js";
import {
  createPaperServer,
  standStill,
  walkAgain,
  type PaperOptions,
} from "./testing/paper-server.js";

const at = { x: 9, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;

async function start(block: string, inventory: NonNullable<PaperOptions["inventory"]>) {
  server = await createPaperServer({ inventory, blocks: [{ at, name: block }] });
  return server;
}
const abortAfter = (ms: number) => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), ms);
  server.ctx.signal = abort.signal;
};
/** Nothing is lost, and client and server agree, with no window left open on either side. */
async function expectHeld(held: Record<string, number>) {
  await server.settle(300);
  expect(server.held()).toEqual(held);
  expect(server.believed()).toEqual(held);
  expect([server.thrown, server.stranded()]).toEqual([[], []]);
  expect([server.windowOpen(), server.bot.currentWindow]).toEqual([false, null]);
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

describe("chest", () => {
  const logs = { 36: { name: "oak_log", count: 10 } };

  it("moves items both ways", async () => {
    await start("chest", logs);
    expect(await depositItem(server.ctx, "oak_log", 6, at)).toMatchObject({
      success: true,
      data: { deposited: 6 },
    });
    expect(await withdrawItem(server.ctx, "oak_log", 2, at)).toMatchObject({
      success: true,
      data: { count: 2 },
    });
    expect(server.chest(at)).toEqual({ oak_log: 4 });
    await expectHeld({ oak_log: 6 });
  }, 15_000);

  it("does not claim a deposit the server refused", async () => {
    await start("chest", logs);
    server.rules.refuseClicks = true;
    const result = await depositItem(server.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "DEPOSIT_FAILED" });
    await expectHeld({ oak_log: 10 });
  }, 15_000);

  it("does not claim a withdrawal the server refused", async () => {
    await start("chest", {});
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    server.rules.refuseClicks = true;
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result.success).toBe(false);
    expect(server.chest(at)).toEqual({ oak_log: 10 });
    await expectHeld({});
  }, 15_000);

  it.each([1, 2])(
    "does not claim a deposit when the chest closes by itself at click %i",
    async (click) => {
      await start("chest", logs);
      server.rules.closeAtClick = click;
      const result = await depositItem(server.ctx, "oak_log", 10, at);
      expect(result).toMatchObject({ success: false, error: "The chest was closed meanwhile" });
      expect(server.chest(at)).toEqual({});
      await expectHeld({ oak_log: 10 });
    },
    15_000,
  );

  it("stops waiting when interrupted, and does not leave the late chest open", async () => {
    await start("chest", logs);
    server.rules.openDelayMs = 1_000;
    abortAfter(100);
    const started = Date.now();
    const result = await depositItem(server.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    expect(Date.now() - started).toBeLessThan(700);
    await server.settle(1_200);
    await expectHeld({ oak_log: 10 });
  }, 15_000);

  it("takes items onto a stack that has room when no slot is free", async () => {
    const full = Object.fromEntries(
      Array.from({ length: 36 }, (_, i) => [i + 9, { name: "dirt", count: 64 }]),
    );
    await start("chest", { ...full, 20: { name: "oak_log", count: 5 } });
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result).toMatchObject({ success: true, data: { count: 4 } });
    expect(server.chest(at)).toEqual({ oak_log: 6 });
    await expectHeld({ dirt: 35 * 64, oak_log: 9 });
  }, 15_000);
});

describe("crafting table", () => {
  const planks = { 36: { name: "oak_planks", count: 10 } };

  it("waits for a table that opens late instead of crafting after a reported failure", async () => {
    await start("crafting_table", planks);
    server.rules.openDelayMs = 7_000;
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({ success: true, data: { count: 1 } });
    await expectHeld({ oak_planks: 2, chest: 1 });
  }, 20_000);

  it("crafts nothing after it was interrupted while the table opened", async () => {
    await start("crafting_table", planks);
    server.rules.openDelayMs = 1_000;
    abortAfter(300);
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    await server.settle(2_000);
    await expectHeld({ oak_planks: 10 });
  }, 15_000);

  it("says that the table closed, and gives everything back", async () => {
    await start("crafting_table", planks);
    server.rules.closeAtClick = 4;
    const started = Date.now();
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({
      success: false,
      code: "CRAFT_FAILED",
      error: "Couldn't craft chest: The crafting table was closed meanwhile",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expectHeld({ oak_planks: 10 });
  }, 15_000);
});

it("a hand craft waits for the server's inventory on a slow connection", async () => {
  await start("stone", { 36: { name: "oak_log", count: 2 } });
  server.rules.latencyMs = 800;
  const result = await craftItem(server.ctx, "oak_planks", 1);
  expect(result).toMatchObject({ success: true, data: { count: 4 } });
  await server.settle(3_000);
  await expectHeld({ oak_log: 1, oak_planks: 4 });
}, 30_000);

describe("furnace", () => {
  const ore = { 36: { name: "raw_iron", count: 3 }, 37: { name: "coal", count: 2 } };

  it("opens again when it closes while cooking", async () => {
    await start("furnace", ore);
    setTimeout(() => server.closeFromServer(), 350);
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
    expect(result).toMatchObject({ success: true, data: { produced: 3 } });
    await expectHeld({ coal: 1, iron_ingot: 3 });
  }, 15_000);

  it("takes its items back when interrupted just as it closes", async () => {
    await start("furnace", ore);
    setTimeout(() => server.closeFromServer(), 350);
    abortAfter(350);
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    await server.settle(300);
    const held = server.held();
    expect((held.raw_iron ?? 0) + (held.iron_ingot ?? 0)).toBe(3);
    await expectHeld(held);
  }, 15_000);

  it("does not wait for food the furnace never took", async () => {
    await start("furnace", ore);
    server.rules.refuseClicks = true;
    const started = Date.now();
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 1, at);
    expect(result).toMatchObject({
      success: false,
      error: "The furnace did not take the raw_iron",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expectHeld({ raw_iron: 3, coal: 2 });
  }, 15_000);
});
