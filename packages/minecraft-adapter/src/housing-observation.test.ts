import { describe, expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";
import { HousingObservationCache, observedHousingBlocks } from "./minecraft-body.js";

describe("housing furnishing observation", () => {
  it("returns only loaded beds and chests from the current body", () => {
    const bed = { x: 1, y: 64, z: 2 };
    const chest = { x: 2, y: 64, z: 2 };
    const stale = { x: 3, y: 64, z: 2 };
    const findBlocks = vi.fn(() => [bed, chest, stale]);
    const bot = {
      entity: {},
      registry: { blocksByName: { red_bed: { id: 1 }, chest: { id: 2 }, stone: { id: 3 } } },
      findBlocks,
      blockAt: (pos: { x: number }) =>
        pos.x === 1 ? { name: "red_bed" } : pos.x === 2 ? { name: "chest" } : null,
    } as unknown as Bot;
    expect(observedHousingBlocks(bot)).toEqual([
      { name: "red_bed", position: bed },
      { name: "chest", position: chest },
    ]);
    expect(findBlocks).toHaveBeenCalledWith({ matching: [1, 2], maxDistance: 64, count: 128 });
    expect(observedHousingBlocks(null)).toEqual([]);
  });

  it("returns no observation if the world becomes unavailable during discovery", () => {
    const bot = {
      entity: {},
      registry: { blocksByName: { chest: { id: 2 } } },
      findBlocks: () => {
        throw new Error("world unloaded");
      },
    } as unknown as Bot;
    expect(observedHousingBlocks(bot)).toEqual([]);
  });

  it("bounds repeated scans and discards cached observations after movement or dimension changes", () => {
    const pos = { x: 0, y: 64, z: 0 };
    const findBlocks = vi.fn(() => [{ x: 1, y: 64, z: 0 }]);
    const bot = {
      entity: { position: pos },
      game: { dimension: "minecraft:overworld" },
      registry: { blocksByName: { chest: { id: 2 } } },
      findBlocks,
      blockAt: () => ({ name: "chest" }),
    } as unknown as Bot;
    const cache = new HousingObservationCache();
    const first = cache.read(bot, 100);
    first[0]!.position.x = 999;
    expect(cache.read(bot, 200)[0]?.position.x).toBe(1);
    expect(findBlocks).toHaveBeenCalledTimes(1);
    pos.x = 5;
    cache.read(bot, 300);
    expect(findBlocks).toHaveBeenCalledTimes(2);
    (bot.game as unknown as { dimension: string }).dimension = "minecraft:the_nether";
    cache.read(bot, 400);
    expect(findBlocks).toHaveBeenCalledTimes(3);
    cache.read(bot, 5_500);
    expect(findBlocks).toHaveBeenCalledTimes(4);
    expect(cache.read(null, 5_600)).toEqual([]);
  });
});
