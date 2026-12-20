import { afterEach, describe, expect, it } from "vitest";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";
import { craftItem } from "./inventory.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("crafting table authorization", () => {
  it("refuses a table when authorization is revoked during navigation", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [
        { name: "oak_planks", count: 3 },
        { name: "stick", count: 2 },
      ],
      craftingTables: [{ x: 1, y: 64, z: 0 }],
    });
    setNavigationBackend(fx.nav);
    let checks = 0;
    fx.ctx.authorizeCraftingTable = () => ++checks === 1;
    const result = await craftItem(fx.ctx, "wooden_pickaxe", 1);
    expect(checks).toBeGreaterThan(1);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("ACCESS_DENIED");
    expect(fx.stats.craftCalls).toHaveLength(0);
    expect(fx.count("wooden_pickaxe")).toBe(0);
  });

  it("waits for a late inventory update instead of reporting a false failure (#114)", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [{ name: "oak_log", count: 1 }],
      lateResultMs: 1_200,
    });
    setNavigationBackend(fx.nav);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(true);
    expect(fx.count("oak_planks")).toBeGreaterThan(0);
    expect(fx.count("oak_log")).toBe(0);
  });

  it("still fails clearly, with the cause, when the item never arrives (#114)", async () => {
    const fx = createMineflayerCraftFixture({
      inventory: [{ name: "oak_log", count: 1 }],
      lateResultMs: 60_000,
    });
    setNavigationBackend(fx.nav);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("VERIFY_FAILED");
      expect(result.error).toContain("inventory did not increase");
    }
  }, 30_000);
});
