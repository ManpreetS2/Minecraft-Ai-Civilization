import { describe, expect, it } from "vitest";
import { freeStorageSlot } from "./inventory.js";

const item = { name: "stick", count: 1 };

describe("freeStorageSlot", () => {
  it("never picks a crafting-table grid slot", () => {
    // Slots 0-9 are the result and the 3x3 grid; all are empty here.
    const slots = Array.from({ length: 46 }, () => null);
    expect(freeStorageSlot({ type: "minecraft:crafting", slots })).toBe(10);
    expect(freeStorageSlot({ type: "minecraft:crafting", slots, inventoryStart: 10 })).toBe(10);
  });

  it("skips used slots and reports a full inventory", () => {
    const slots = Array.from({ length: 46 }, (_, slot) =>
      slot >= 10 && slot !== 45 ? item : null,
    );
    expect(freeStorageSlot({ type: "minecraft:crafting", slots })).toBe(45);
    slots[45] = item;
    expect(freeStorageSlot({ type: "minecraft:crafting", slots })).toBeUndefined();
  });
});
