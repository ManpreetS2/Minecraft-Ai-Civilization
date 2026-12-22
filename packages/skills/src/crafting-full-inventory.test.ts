/**
 * With no room for the result, Mineflayer throws the crafted item on the ground after the
 * ingredients are used up. craftItem must refuse first and leave the inventory alone.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { craftItem } from "./inventory.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

/** `slots` full stacks of junk, so only 36 - `slots` - held stacks remain free. */
const junk = (slots: number) => Array.from({ length: slots }, () => ({ name: "dirt", count: 64 }));

function setup(inventory: Array<{ name: string; count: number }>, table = false) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({
    inventory,
    ...(table ? { craftingTables: [{ x: 1, y: 64, z: 0 }] } : {}),
  });
  setNavigationBackend(fx.nav as NavigationBackend);
  return fx;
}

describe("crafting with a full inventory", () => {
  it("refuses planks with no free slot and keeps the log", async () => {
    const fx = setup([{ name: "oak_log", count: 24 }, ...junk(35)]);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
    expect(fx.count("oak_log")).toBe(24);
    expect(fx.stats.craftCalls).toEqual([]);
  });

  it("refuses a table recipe with no free slot and keeps the planks", async () => {
    const fx = setup([{ name: "oak_planks", count: 20 }, ...junk(35)], true);
    const result = await craftItem(fx.ctx, "chest", 1);
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
    expect(fx.count("oak_planks")).toBe(20);
  });

  it("refuses when the matching stack is too full to take the whole result", async () => {
    const fx = setup([
      { name: "oak_log", count: 2 },
      { name: "oak_planks", count: 62 },
      ...junk(34),
    ]);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
    expect(fx.count("oak_log")).toBe(2);
    expect(fx.count("oak_planks")).toBe(62);
  });

  it("crafts into a partial stack of the same item", async () => {
    const fx = setup([
      { name: "oak_log", count: 2 },
      { name: "oak_planks", count: 8 },
      ...junk(34),
    ]);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(true);
    expect(fx.count("oak_planks")).toBe(12);
  });

  it("crafts when using up an ingredient stack frees the slot", async () => {
    const fx = setup([{ name: "oak_log", count: 1 }, ...junk(35)]);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(true);
    expect(fx.count("oak_planks")).toBe(4);
  });

  it("throws nothing away while getting ready to craft", async () => {
    const fx = setup([{ name: "oak_log", count: 24 }, ...junk(35)]);
    const before = fx.totalItems();
    await craftItem(fx.ctx, "oak_planks", 1);
    expect(fx.totalItems()).toBe(before);
  });

  it("refuses two crafts when the first would not yet free a slot", async () => {
    const fx = setup([{ name: "oak_log", count: 2 }, ...junk(35)]);
    const result = await craftItem(fx.ctx, "oak_planks", 8);
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
    expect(fx.count("oak_log")).toBe(2);
  });

  it("uses the wood type whose stack it can use up", async () => {
    const fx = setup([
      { name: "oak_planks", count: 64 },
      { name: "birch_planks", count: 2 },
      ...junk(34),
    ]);
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(result.success).toBe(true);
    expect(fx.count("oak_planks")).toBe(64);
    expect(fx.count("stick")).toBe(4);
  });
});
