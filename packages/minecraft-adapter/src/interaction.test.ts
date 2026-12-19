import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import {
  findReachableInteractionPosition,
  findReachablePlacementPosition,
  interactionCandidates,
  isWalkableStanding,
  rankedInteractionPositions,
} from "./interaction.js";

function fakeBot(
  cells: Record<string, { name: string; boundingBox: string }>,
  origin = { x: 0.5, y: 64, z: 0.5 },
): Bot {
  return {
    username: "MechProbe",
    entity: { position: origin },
    blockAt(pos: { x: number; y: number; z: number }) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      return cells[key] ?? { name: "air", boundingBox: "empty" };
    },
  } as unknown as Bot;
}

function grassPadWithLog(): Record<string, { name: string; boundingBox: string }> {
  const cells: Record<string, { name: string; boundingBox: string }> = {};
  for (let x = 0; x <= 8; x += 1) {
    for (let z = 0; z <= 8; z += 1) {
      cells[`${x},63,${z}`] = { name: "grass_block", boundingBox: "block" };
      cells[`${x},64,${z}`] = { name: "air", boundingBox: "empty" };
      cells[`${x},65,${z}`] = { name: "air", boundingBox: "empty" };
    }
  }
  cells["5,64,5"] = { name: "oak_log", boundingBox: "block" };
  cells["5,65,5"] = { name: "oak_log", boundingBox: "block" };
  return cells;
}

describe("interaction standing cells", () => {
  it("never treats the target block cell as the standing cell", () => {
    const bot = fakeBot(grassPadWithLog());
    const target = { x: 5, y: 64, z: 5 };
    expect(isWalkableStanding(bot, target)).toBe(false);
    const standing = findReachableInteractionPosition(bot, target);
    expect(standing).toBeDefined();
    expect(standing).not.toEqual(target);
    expect(standing?.x === target.x && standing?.z === target.z).toBe(false);
    const candidates = interactionCandidates(bot, target);
    expect(
      candidates.every(
        (cell) => !(cell.x === target.x && cell.y === target.y && cell.z === target.z),
      ),
    ).toBe(true);
  });

  it("includes y+1 standing cells when a step exists beside the target", () => {
    const cells = grassPadWithLog();
    cells["4,64,4"] = { name: "dirt", boundingBox: "block" };
    cells["4,65,4"] = { name: "air", boundingBox: "empty" };
    cells["4,66,4"] = { name: "air", boundingBox: "empty" };
    const bot = fakeBot(cells);
    const target = { x: 5, y: 64, z: 5 };
    const candidates = interactionCandidates(bot, target);
    expect(candidates.some((cell) => cell.x === 4 && cell.y === 65 && cell.z === 4)).toBe(true);
  });

  it("places high wall/roof cells from the ground instead of pathing to the target Y", () => {
    const cells = grassPadWithLog();
    const bot = fakeBot(cells, { x: 3.5, y: 64, z: 3.5 });
    const standing = findReachablePlacementPosition(bot, { x: 5, y: 66, z: 5 });
    expect(standing).toBeDefined();
    expect(standing?.y).toBe(64);
    expect(standing?.x === 5 && standing?.z === 5).toBe(false);
  });

  it("does not rank farmland or wheat as harvest standing cells", () => {
    const cells: Record<string, { name: string; boundingBox: string }> = {};
    for (let x = 20; x <= 22; x += 1) {
      for (let z = 238; z <= 242; z += 1) {
        cells[`${x},68,${z}`] = {
          name: z >= 240 ? "farmland" : "grass_block",
          boundingBox: "block",
        };
        cells[`${x},69,${z}`] = { name: z >= 240 ? "wheat" : "air", boundingBox: "empty" };
        cells[`${x},70,${z}`] = { name: "air", boundingBox: "empty" };
      }
    }
    const bot = fakeBot(cells, { x: 20.5, y: 69, z: 238.5 });
    const ranked = rankedInteractionPositions(bot, { x: 21, y: 69, z: 241 });
    expect(ranked.some((pos) => pos.z >= 240)).toBe(false);
    expect(ranked.some((pos) => pos.z === 238 || pos.z === 239)).toBe(true);
  });
});
