/** A first farm: seeds come from grass, and a plot's water counts wherever the citizen stands. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import type { SkillContext } from "./context.js";
import { collectItem } from "./gather.js";
import { gatherSeeds, inspectFarm } from "./farm.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

/** `seedEvery`: one grass in this many gives a seed; 0 is never. */
function meadow(grass: number, seedEvery: number, pickupDelayMs = 500) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, pickupDelayMs });
  setNavigationBackend(fx.nav);
  for (let i = 0; i < grass; i += 1)
    fx.world.set(`${1 + (i % 5)},64,${1 + Math.floor(i / 5)}`, "short_grass");
  let broken = 0;
  const dig = fx.bot.dig.bind(fx.bot);
  fx.bot.dig = async (block) => {
    const { x, z } = block.position;
    await dig(block);
    broken += 1;
    if (!seedEvery || broken % seedEvery !== 0) return;
    // The server shows a drop a few ticks after the dig.
    setTimeout(() => {
      const id = 500 + broken;
      const position = new Vec3(x + 0.5, 64.25, z + 0.5);
      const item = { name: "wheat_seeds", count: 1 };
      fx.dropped.push({ id, name: "item", position, item, since: Date.now() });
      (fx.bot.entities as Record<string, unknown>)[id] = {
        id,
        name: "item",
        type: "other",
        objectType: "Item",
        position,
        getDroppedItem: () => item,
      };
    }, 150);
  };
  return { fx, broken: () => broken };
}

describe("gatherSeeds", () => {
  it("breaks grass until it holds two seeds, and no more", async () => {
    const { fx, broken } = meadow(20, 3);
    expect(await gatherSeeds(fx.ctx)).toMatchObject({ success: true, data: { collected: 2 } });
    expect(broken()).toBe(6);
  }, 30_000);

  it("gives up after a bounded number, and says none were found", async () => {
    const { fx, broken } = meadow(25, 0);
    expect(await gatherSeeds(fx.ctx)).toMatchObject({ success: false, code: "ITEM_NOT_FOUND" });
    expect(broken()).toBe(16);
  }, 30_000);

  it("still gets a seed that only the last grass dropped", async () => {
    const { fx, broken } = meadow(3, 3);
    expect(await gatherSeeds(fx.ctx)).toMatchObject({ success: true, data: { collected: 1 } });
    expect(broken()).toBe(3);
  }, 30_000);

  it("passes over grass it may not take, however near, and never breaks it", async () => {
    const { fx } = meadow(25, 1);
    const theirs = (p: { z: number }) => p.z < 5;
    fx.ctx.authorizeGatherBlock = (p) => !theirs(p);
    expect(await gatherSeeds(fx.ctx)).toMatchObject({ success: true });
    for (let x = 1; x <= 5; x += 1)
      for (let z = 1; z < 5; z += 1) expect(fx.world.get(`${x},64,${z}`)).toBe("short_grass");
    fx.ctx.authorizeGatherBlock = () => false;
    const left = fx.blocksNamed("short_grass");
    expect(await gatherSeeds(fx.ctx)).toMatchObject({ success: false, code: "ITEM_NOT_FOUND" });
    expect(fx.blocksNamed("short_grass")).toBe(left);
  }, 30_000);

  it("says there is no grass when there is none", async () => {
    const { fx } = meadow(0, 1);
    expect(await gatherSeeds(fx.ctx)).toMatchObject({
      success: false,
      error: "No seeds, and no grass nearby that you may break for them",
    });
  });
});

describe("a drop that cannot be picked up for its first 500 ms", () => {
  it("is waited for by a citizen standing on it", async () => {
    const { fx } = meadow(1, 1);
    await fx.bot.dig(fx.bot.blockAt(new Vec3(1, 64, 1)) as never);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await collectItem(fx.ctx, undefined, 8)).toMatchObject({ success: true });
    expect(fx.count("wheat_seeds")).toBe(1);
  });
});

describe("a drop a little beyond reach", () => {
  // Where a rehearsal hunt ended: "arrived", 1.48 blocks from the meat, which stayed on the ground.
  const beyond = () => {
    const fx = createMineflayerCraftFixture({ start: { x: -70.524, y: 64, z: -56.007 } });
    setNavigationBackend(fx.nav);
    const item = { name: "porkchop", count: 2 };
    const position = new Vec3(-72, 64, -56);
    fx.dropped.push({ id: 900, name: "item", position, item });
    (fx.bot.entities as Record<string, unknown>)[900] = {
      id: 900,
      name: "item",
      position,
      getDroppedItem: () => item,
    };
    return fx;
  };

  it("is stepped onto and picked up", async () => {
    const fx = beyond();
    expect(await collectItem(fx.ctx, undefined, 8)).toMatchObject({ success: true });
    expect(fx.count("porkchop")).toBe(2);
  });

  it("is left alone, like the rest, once one step takes far too long", async () => {
    const fx = beyond();
    const second = { ...(fx.bot.entities as unknown as Record<string, object>)[900]!, id: 901 };
    (fx.bot.entities as unknown as Record<string, unknown>)[901] = second;
    const stepIntoCell = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      return false;
    });
    setNavigationBackend({ ...fx.nav, stepIntoCell });
    expect((await collectItem(fx.ctx, undefined, 8)).success).toBe(false);
    expect(stepIntoCell).toHaveBeenCalledTimes(1);
  });
});

describe("inspectFarm", () => {
  it("sees the water beside a plot the citizen has not walked to yet", () => {
    const water = new Vec3(16, 63, 1);
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: (p: Vec3) => ({
        name: p.equals(water) ? "water" : p.y < 64 ? "grass_block" : "air",
        position: p,
      }),
      findBlocks: ({ maxDistance }: { maxDistance: number }) => (maxDistance >= 16 ? [water] : []),
    } as unknown as SkillContext["bot"];
    expect(inspectFarm(bot, { x: 12, y: 63, z: 0 }, 3).hydrated).toBe(true);
    expect(inspectFarm(bot, { x: 4, y: 63, z: 0 }, 3).hydrated).toBe(false);
  });
});
