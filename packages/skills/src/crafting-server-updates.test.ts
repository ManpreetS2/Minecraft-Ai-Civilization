/**
 * #114: inventory updates from the server that are late, repeated or missing while crafting.
 * A craft whose outcome is unknown must not be followed by a second one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { craftItem } from "./inventory.js";
import {
  createMineflayerCraftFixture,
  type CraftFixtureOptions,
} from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

/** Two wood types, so there is a second stick recipe to fall back to. */
const twoWoods = [
  { name: "oak_planks", count: 4 },
  { name: "birch_planks", count: 4 },
];

function setup(options: CraftFixtureOptions = {}) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({ inventory: twoWoods, ...options });
  setNavigationBackend(fx.nav);
  const planks = () => fx.count("oak_planks") + fx.count("birch_planks");
  return { fx, planks };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("crafting with unreliable inventory updates", () => {
  it("counts a slightly late result once", async () => {
    const { fx, planks } = setup({ lateResultMs: 1_200 });
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result).toMatchObject({ success: true, data: { count: 4 } });
    expect(fx.stats.craftCalls).toHaveLength(1);
    expect(planks()).toBe(6);
  }, 30_000);

  it("does not craft again while a very late result is still coming", async () => {
    const { fx, planks } = setup({ lateResultMs: 4_000 });
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result).toMatchObject({ success: false, code: "VERIFY_FAILED" });
    expect(fx.stats.craftCalls).toHaveLength(1);
    await sleep(2_000);
    expect(planks()).toBe(6);
    expect(fx.count("stick")).toBe(4);
  }, 30_000);

  it("does not craft again when the result never shows", async () => {
    const { fx, planks } = setup({ lateResultMs: 60_000 });
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result).toMatchObject({ success: false, code: "VERIFY_FAILED" });
    expect(fx.stats.craftCalls).toHaveLength(1);
    expect(planks()).toBe(6);
  }, 30_000);

  it("does not craft again when craft() fails after taking the ingredients", async () => {
    const { fx, planks } = setup({ lateResultMs: 60_000 });
    const craft = fx.bot.craft.bind(fx.bot);
    fx.bot.craft = async (...args) => {
      await craft(...args);
      throw new Error("Event updateSlot:0 did not fire within timeout");
    };
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result.success).toBe(false);
    expect(fx.stats.craftCalls).toHaveLength(1);
    expect(planks()).toBe(6);
  }, 30_000);

  it("does not start a second craft after one that never finished", async () => {
    const { fx } = setup();
    let calls = 0;
    fx.bot.craft = () => {
      calls += 1;
      return new Promise<void>(() => undefined);
    };
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result.success).toBe(false);
    expect(calls).toBe(1);
  }, 30_000);

  it("still tries the other wood when craft() refuses before taking anything", async () => {
    const { fx, planks } = setup();
    const craft = fx.bot.craft.bind(fx.bot);
    let calls = 0;
    fx.bot.craft = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("missing ingredient");
      await craft(...args);
    };
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result.success).toBe(true);
    expect(planks()).toBe(6);
  }, 30_000);

  it("finds a result the client only learns of by asking the server", async () => {
    const { fx } = setup({ lateResultMs: 60_000 });
    const sync = vi.fn(async () => {
      if (fx.stats.craftCalls.length && !fx.count("stick")) {
        const stack = { name: "stick", type: 0, count: 4, slot: 30, metadata: null };
        fx.items.push(stack);
        (fx.bot.inventory.slots as unknown[])[30] = stack;
      }
    });
    fx.bot._syncWindow = sync;
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result).toMatchObject({ success: true, data: { count: 4 } });
    expect(fx.stats.craftCalls).toHaveLength(1);
  }, 30_000);

  it("counts a result the server sends twice once", async () => {
    const { fx } = setup();
    const craft = fx.bot.craft.bind(fx.bot);
    fx.bot.craft = async (...args) => {
      await craft(...args);
      // A repeated slot update replaces the stack in that slot; it does not add to it.
      const at = fx.items.findIndex((stack) => stack.name === "stick");
      fx.items[at] = { ...fx.items[at]! };
    };
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result).toMatchObject({ success: true, data: { count: 4 } });
    expect(fx.count("stick")).toBe(4);
  }, 30_000);
});
