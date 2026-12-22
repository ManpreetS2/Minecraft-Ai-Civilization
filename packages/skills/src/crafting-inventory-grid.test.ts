/** #123 / smoke test 5: a failed 2x2 craft leaves ingredients in the player inventory grid or on the cursor. */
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

type Stack = { name: string; count: number } | null;

function setup(options: CraftFixtureOptions) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture(options);
  setNavigationBackend(fx.nav);
  const slots = fx.bot.inventory.slots as unknown as Stack[];
  /** Every unit of `name`: inventory, grid and cursor. */
  const total = (name: string) =>
    fx.count(name) +
    [slots[1], slots[2], slots[3], slots[4], fx.bot.inventory.selectedItem].reduce(
      (sum, stack) => sum + (stack?.name === name ? stack.count : 0),
      0,
    );
  return { fx, slots, total };
}

/** Fill the 36 storage slots; `planks` is one partial or full plank stack among them. */
function fullInventory(planks: number) {
  return [
    { name: "acacia_planks", count: planks },
    ...Array.from({ length: 35 }, () => ({ name: "cobblestone", count: 64 })),
  ];
}

describe("2x2 crafting leftovers (no window open)", () => {
  it("returns planks stranded in the grid and reports the craft as failed", async () => {
    const { fx, slots, total } = setup({
      inventory: [{ name: "acacia_planks", count: 4 }],
      strandIn2x2: { grid: 2 },
    });
    // Result, armour and off-hand slots are not part of the clean-up.
    const untouched = [0, 5, 45].map((slot) => (slots[slot] = { name: "stick", count: 1 }));
    const result = await craftItem(fx.ctx, "crafting_table", 1);
    expect(result.success).toBe(false);
    expect(fx.count("acacia_planks")).toBe(2);
    expect(total("acacia_planks")).toBe(2);
    expect(fx.stats.clicks).toEqual([1]);
    expect([0, 5, 45].map((slot) => slots[slot])).toEqual(untouched);
  }, 30_000);

  it("returns them when only the sync shows they are still there", async () => {
    const { fx, slots, total } = setup({
      inventory: [{ name: "acacia_planks", count: 4 }],
      strandIn2x2: { grid: 2, onSync: true },
    });
    const result = await craftItem(fx.ctx, "crafting_table", 1);
    expect(result.success).toBe(false);
    expect(slots[1]).toBeNull();
    expect(fx.count("acacia_planks")).toBe(2);
    expect(total("acacia_planks")).toBe(2);
  }, 30_000);

  it("puts a stack left on the cursor back into the inventory", async () => {
    const { fx, total } = setup({
      inventory: [{ name: "acacia_planks", count: 4 }],
      strandIn2x2: { cursor: 2, onSync: true },
    });
    const result = await craftItem(fx.ctx, "crafting_table", 1);
    expect(result.success).toBe(false);
    expect(fx.bot.inventory.selectedItem).toBeNull();
    expect(fx.count("acacia_planks")).toBe(2);
    expect(total("acacia_planks")).toBe(2);
  }, 30_000);

  it("does not report success when the only gain is old leftovers of the wanted item", async () => {
    const { fx, slots, total } = setup({ inventory: [{ name: "acacia_log", count: 1 }] });
    slots[1] = { name: "acacia_planks", count: 4 };
    Object.assign(fx.bot, { craft: async () => undefined });
    const result = await craftItem(fx.ctx, "acacia_planks", 1);
    expect(result.success).toBe(false);
    expect(fx.count("acacia_planks")).toBe(4);
    expect(total("acacia_planks")).toBe(4);
  }, 30_000);

  it("with a full inventory keeps the items where they are and does not craft over them", async () => {
    const { fx, slots, total } = setup({ inventory: fullInventory(64) });
    slots[1] = { name: "acacia_planks", count: 2 };
    fx.bot.inventory.selectedItem = { name: "acacia_planks", count: 3 };
    const result = await craftItem(fx.ctx, "crafting_table", 1);
    expect(result).toMatchObject({ success: false, code: "CRAFT_FAILED" });
    expect(total("acacia_planks")).toBe(69);
    expect(slots[1]).toEqual({ name: "acacia_planks", count: 2 });
    expect(fx.stats.craftCalls).toEqual([]);
    // Nothing was thrown outside the window.
    expect(fx.stats.clicks).not.toContain(-999);
  }, 30_000);

  it("with a full inventory joins the cursor stack onto a partial one", async () => {
    const { fx, total } = setup({ inventory: fullInventory(60) });
    fx.bot.inventory.selectedItem = { name: "acacia_planks", count: 3 };
    const result = await craftItem(fx.ctx, "stick", 1);
    expect(fx.bot.inventory.selectedItem).toBeNull();
    expect(fx.stats.clicks).toEqual([9]);
    // The sticks have nowhere to go, so nothing is crafted and no plank is spent on them.
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
    expect(total("acacia_planks")).toBe(63);
    expect(fx.stats.craftCalls).toEqual([]);
  }, 30_000);
});
