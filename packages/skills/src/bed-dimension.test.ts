/** A bed explodes when used in the Nether or the End. */
import { describe, expect, it, vi } from "vitest";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";
import { placeBlock, sleep } from "./world.js";

describe("a bed outside the Overworld", () => {
  it.each(["the_nether", "minecraft:the_end", undefined])(
    "is not used in %s",
    async (dimension) => {
      const fx = createMineflayerCraftFixture();
      const used = vi.fn(async () => undefined);
      Object.assign(fx.bot, {
        game: { dimension },
        sleep: used,
        time: { timeOfDay: 15_000 },
        blockAt: () => ({ name: "red_bed", boundingBox: "block" }),
      });
      expect(await sleep(fx.ctx, { x: 1, y: 64, z: 0 })).toMatchObject({
        success: false,
        error: expect.stringMatching(/explode/),
      });
      expect(used).not.toHaveBeenCalled();
    },
  );

  it.each(["the_nether", "minecraft:the_end", undefined])(
    "is not put down in %s, not even for a building",
    async (dimension) => {
      const fx = createMineflayerCraftFixture({ inventory: [{ name: "red_bed", count: 1 }] });
      Object.assign(fx.bot, { game: { dimension } });
      expect(
        await placeBlock(
          fx.ctx,
          "minecraft:red_bed",
          { x: 1, y: 64, z: 0 },
          { purpose: "shelter_blueprint", item: "red_bed" },
        ),
      ).toMatchObject({ success: false, error: expect.stringMatching(/explode/) });
      expect(fx.stats.placed).toEqual([]);
    },
  );
});
