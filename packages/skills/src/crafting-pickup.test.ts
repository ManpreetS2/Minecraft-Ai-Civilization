/**
 * #114: something picked up in the middle of a 2x2 craft. Mineflayer's own crafting code, against a
 * model of the server's inventory (see testing/inventory-server.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { craftItem } from "./inventory.js";
import { createInventoryServer } from "./testing/inventory-server.js";

const LATENCY_MS = 20;
/** A hand craft takes 3 (planks) to 7 (table) clicks. */
const CLICKS = [1, 2, 3, 4, 5, 6, 7];

type Inventory = Parameters<typeof createInventoryServer>[0];

async function craftWithPickup(inventory: Inventory, item: string, pickUpBeforeClick?: number) {
  const server = createInventoryServer(inventory, LATENCY_MS);
  await server.join();
  if (pickUpBeforeClick) server.pickUpBeforeClick(pickUpBeforeClick, "oak_sapling");
  const result = await craftItem(server.ctx, item, 1);
  // Clicks and pickups still under way reach the server.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const { oak_sapling: _picked, ...held } = server.held();
  return {
    success: result.success,
    held,
    stranded: server.stranded(),
    thrown: server.thrown,
  };
}

const CASES: Array<{ item: string; inventory: Inventory; before: object; after: object }> = [
  {
    item: "crafting_table",
    inventory: { 36: { name: "oak_planks", count: 5 } },
    before: { oak_planks: 5 },
    after: { crafting_table: 1, oak_planks: 1 },
  },
  {
    item: "oak_planks",
    inventory: { 36: { name: "oak_log", count: 1 }, 37: { name: "oak_planks", count: 7 } },
    before: { oak_log: 1, oak_planks: 7 },
    after: { oak_planks: 11 },
  },
];

describe("picking something up during a hand craft", () => {
  it.each(CASES)(
    "leaves nothing on the cursor or in the grid: $item",
    async ({ item, inventory, before, after }) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const runs = await Promise.all(
        CLICKS.map((click) => craftWithPickup(inventory, item, click)),
      );
      // A craft the pickup spoilt may fail, but then every ingredient is back.
      expect(runs).toEqual(
        runs.map(({ success }) => ({
          success,
          held: success ? after : before,
          stranded: [],
          thrown: [],
        })),
      );
      expect(await craftWithPickup(inventory, item)).toEqual({
        success: true,
        held: after,
        stranded: [],
        thrown: [],
      });
    },
    30_000,
  );
});
