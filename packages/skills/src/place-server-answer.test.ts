/** Placing, hoeing and planting when the server's answer is late: Mineflayer's own bot against a model of the server. */
import { navigationBackend } from "@civ/minecraft-adapter";
import { ok } from "@civ/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plantCrop, tillSoil } from "./farm.js";
import { obtainItem } from "./obtain.js";
import {
  createPaperServer,
  standStill,
  walkAgain,
  type PaperOptions,
} from "./testing/paper-server.js";
import { placeBlock } from "./world.js";

const at = { x: 7, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;
const placed = vi.fn();

async function start(
  item: string,
  blocks: PaperOptions["blocks"] = [],
  more: PaperOptions["inventory"] = {},
) {
  const inventory = { ...more, 36: { name: item, count: 1 } };
  server = await createPaperServer({ inventory, blocks });
  server.ctx.onBlockPlaced = placed;
}

beforeEach(() => {
  placed.mockClear();
  standStill();
});
afterEach(async () => {
  await server.stop();
  walkAgain();
});

describe("placing", () => {
  it("counts a block the server confirms after Mineflayer stopped waiting", async () => {
    await start("oak_log");
    server.rules.placeDelayMs = 5_400;
    const result = await placeBlock(server.ctx, "oak_log", at);
    expect(result.success).toBe(true);
    expect(placed).toHaveBeenCalledWith("oak_log", at);
  }, 20_000);

  it("still reports a refusal at once", async () => {
    await start("oak_log");
    server.rules.refusePlace = true;
    const result = await placeBlock(server.ctx, "oak_log", at);
    expect(result).toMatchObject({ success: false, code: "PLACE_FAILED" });
    expect(result.success ? "" : result.error).toContain("Server refused to place oak_log");
    expect(placed).not.toHaveBeenCalled();
    expect(server.held()).toEqual({ oak_log: 1 });
  });

  it("waits for the upper half of a door", async () => {
    const walls = [6, 8].flatMap((x) =>
      [64, 65].map((y) => ({ at: { x, y, z: 8 }, name: "dirt" })),
    );
    await start("oak_door", walls);
    server.rules.secondHalfDelayMs = 150;
    const result = await placeBlock(server.ctx, "oak_door", at, { purpose: "doorway" });
    expect(result).toMatchObject({ success: true });
    expect(placed).toHaveBeenCalledWith("oak_door", at);
  });

  it("waits for the head of a bed", async () => {
    await start("white_bed");
    server.rules.secondHalfDelayMs = 150;
    const result = await placeBlock(server.ctx, "white_bed", at, { purpose: "chosen_sleep" });
    expect(result).toMatchObject({ success: true });
    expect(placed).toHaveBeenCalledWith("white_bed", at);
  });

  it("does not lose track of its crafting table when the answer is late", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await start("crafting_table", [], { 37: { name: "oak_planks", count: 8 } });
    server.rules.placeDelayMs = 5_400;
    const result = await obtainItem(server.ctx, "chest", 1);
    expect(result).toMatchObject({ success: true });
    expect(placed.mock.calls.map(([name]) => name)).toEqual(["crafting_table"]);
  }, 30_000);
});

describe("whose block it is", () => {
  /** Someone else puts the same block there, and the server refuses ours. */
  const someoneElse = (name: string) => {
    server.rules.refusePlace = true;
    const client = server.client as unknown as { write: (name: string, data: unknown) => void };
    const { write } = client;
    client.write = (packet, data) => {
      if (packet === "block_place") setTimeout(() => server.setBlock(at, name), 100);
      else write(packet, data);
    };
  };

  it("does not record one that someone else put there first", async () => {
    await start("oak_log");
    someoneElse("oak_log");
    const result = await placeBlock(server.ctx, "oak_log", at);
    expect(result).toMatchObject({
      success: true,
      data: { note: "oak_log was already there; nothing was placed" },
    });
    expect(placed).not.toHaveBeenCalled();
    expect(server.held()).toEqual({ oak_log: 1 });
  });

  it("does not pass someone else's crafting table off as its own", async () => {
    await start("crafting_table");
    someoneElse("crafting_table");
    const result = await placeBlock(server.ctx, "crafting_table", at, {
      purpose: "temporary_worksite",
    });
    // Callers record a workstation as theirs on success.
    expect(result).toMatchObject({ success: false, code: "PLACE_FAILED" });
    expect(placed).not.toHaveBeenCalled();
  });

  it("opens nothing when only a neighbour's table is there to place against, and can place beside it", async () => {
    await start("crafting_table", [{ at: { ...at, x: 6 }, name: "crafting_table" }]);
    const purpose = "temporary_worksite" as const;
    const onTop = await placeBlock(
      server.ctx,
      "crafting_table",
      { ...at, x: 6, y: 65 },
      { purpose },
    );
    expect(onTop).toMatchObject({ success: false, code: "PLACE_FAILED" });
    expect(server.sent.filter((s) => s.name === "block_place")).toEqual([]);
    expect(server.ctx.bot.currentWindow).toBeFalsy();
    const beside = await placeBlock(server.ctx, "crafting_table", at, { purpose });
    expect(beside).toMatchObject({ success: true });
    expect(placed.mock.calls).toEqual([["crafting_table", at]]);
  });

  it.each(["oak_log", "crafting_table"])(
    "records its own %s on the next try after an interruption",
    async (item) => {
      await start(item);
      server.rules.placeDelayMs = 5_600;
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 1_000);
      const intent = { purpose: "temporary_worksite" as const };
      const first = await placeBlock({ ...server.ctx, signal: stop.signal }, item, at, intent);
      expect(first.success).toBe(false);
      expect(placed).not.toHaveBeenCalled();
      await server.settle(1_000);
      expect(server.block(at)).toBe(item);
      expect(await placeBlock(server.ctx, item, at, intent)).toMatchObject({ success: true });
      expect(placed.mock.calls).toEqual([[item, at]]);
      // Once is enough.
      await placeBlock(server.ctx, item, at, intent);
      expect(placed).toHaveBeenCalledTimes(1);
    },
    20_000,
  );

  it("does not record one that was there before", async () => {
    await start("oak_log", [{ at, name: "oak_log" }]);
    const result = await placeBlock(server.ctx, "oak_log", at);
    expect(result).toMatchObject({ success: true, data: { note: expect.any(String) } });
    expect(placed).not.toHaveBeenCalled();
  });

  it.each(["before", "during"])(
    "does not succeed with someone else's table that was put there %s the walk",
    async (when) => {
      await start("crafting_table");
      const walk = vi.spyOn(navigationBackend(), "navigateToPlaceBlock");
      walk.mockImplementation(async () => {
        server.setBlock(at, "crafting_table");
        await server.settle();
        return ok({ reached: true }, 0) as never;
      });
      if (when === "before") {
        server.setBlock(at, "crafting_table");
        await server.settle();
      }
      const result = await placeBlock(server.ctx, "crafting_table", at, {
        purpose: "temporary_worksite",
      });
      walk.mockRestore();
      expect(result.success).toBe(false);
      expect(placed).not.toHaveBeenCalled();
      expect(server.held()).toEqual({ crafting_table: 1 });
    },
  );

  it("knows its own from a second try, long after the first was refused", async () => {
    await start("oak_log");
    server.rules.refusePlace = true;
    expect((await placeBlock(server.ctx, "oak_log", at)).success).toBe(false);
    server.rules.refusePlace = false;
    server.rules.placeDelayMs = 5_400;
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 115_000);
    const result = await placeBlock(server.ctx, "oak_log", at);
    clock.mockRestore();
    expect(result).toMatchObject({ success: true });
    expect(placed.mock.calls).toEqual([["oak_log", at]]);
  }, 20_000);

  it("does not record one that replaced its own", async () => {
    await start("oak_log", [], { 37: { name: "dirt", count: 1 } });
    server.rules.placeDelayMs = 5_600;
    await placeBlock({ ...server.ctx, signal: AbortSignal.timeout(1_000) }, "oak_log", at);
    await server.settle(1_000);
    server.setBlock(at, "air");
    server.setBlock(at, "oak_log");
    await server.settle();
    await placeBlock(server.ctx, "oak_log", at);
    expect(placed).not.toHaveBeenCalled();
  }, 20_000);

  it("does not take an item used elsewhere meanwhile for this block", async () => {
    await start("oak_log");
    server.rules.refusePlace = true;
    const other = { x: 9, y: 64, z: 8 };
    server.give(36, { name: "oak_log", count: 5 });
    await server.settle();
    expect((await placeBlock(server.ctx, "oak_log", at)).success).toBe(false);
    server.rules.refusePlace = false;
    expect((await placeBlock(server.ctx, "oak_log", other)).success).toBe(true);
    server.setBlock(at, "oak_log");
    await server.settle();
    await placeBlock(server.ctx, "oak_log", at);
    expect(placed.mock.calls).toEqual([["oak_log", other]]);
  });
});

describe("farming with late block updates", () => {
  it("sees the soil it hoed", async () => {
    await start("wooden_hoe", [{ at, name: "dirt" }]);
    server.rules.placeDelayMs = 700;
    expect(await tillSoil(server.ctx, at)).toMatchObject({ success: true });
  });

  it("sees the crop it planted", async () => {
    await start("wheat_seeds", [{ at, name: "farmland" }]);
    server.rules.placeDelayMs = 700;
    expect(await plantCrop(server.ctx, "wheat", { ...at, y: 65 })).toMatchObject({ success: true });
  });

  it("still says when the hoe did nothing", async () => {
    await start("wooden_hoe", [{ at, name: "dirt" }]);
    server.rules.refuseHoe = true;
    expect(await tillSoil(server.ctx, at)).toMatchObject({
      success: false,
      error: "Hoe did not till farmland, still dirt",
    });
  });
});
