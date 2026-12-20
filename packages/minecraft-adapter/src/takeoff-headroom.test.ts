import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import { recoverTakeoffHeadroom } from "./obstacle-detour.js";
import { evaluateStepJump } from "./step-jump.js";

type Cell = { name: string; boundingBox: string; props?: Record<string, unknown> };

/** Walking "forward" lands on the cell last looked at; dig replaces the block with air. */
function fakeBot(cells: Record<string, Cell>, origin = { x: 5.5, y: 64, z: 5.5 }) {
  const position = { ...origin };
  let lookAtTarget: { x: number; z: number } | undefined;
  let forward = false;
  const dug: string[] = [];
  const bot = {
    username: "CanopyProbe",
    entity: { position, onGround: true, yaw: 0, pitch: 0 },
    blockAt(pos: { x: number; y: number; z: number }) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const cell = cells[key] ?? { name: "air", boundingBox: "empty" };
      return { ...cell, position: pos, getProperties: () => cell.props ?? {} };
    },
    async lookAt(p: { x: number; z: number }) {
      lookAtTarget = { x: p.x, z: p.z };
    },
    async waitForTicks() {
      if (forward && lookAtTarget) {
        position.x = lookAtTarget.x;
        position.z = lookAtTarget.z;
      }
    },
    async dig(block: { position: { x: number; y: number; z: number } }) {
      const key = `${block.position.x},${block.position.y},${block.position.z}`;
      dug.push(`${cells[key]?.name}@${key}`);
      cells[key] = { name: "air", boundingBox: "empty" };
    },
    setControlState: (name: string, value: boolean) => {
      if (name === "forward") forward = value;
    },
    getControlState: () => false,
    clearControlStates: () => {
      forward = false;
    },
  } as unknown as Bot;
  return { bot, position, dug };
}

function grass(): Record<string, Cell> {
  const cells: Record<string, Cell> = {};
  for (let x = 0; x <= 12; x += 1) {
    for (let z = 0; z <= 12; z += 1) {
      cells[`${x},63,${z}`] = { name: "grass_block", boundingBox: "block" };
    }
  }
  return cells;
}

const goal = { x: 8, y: 65, z: 5 };

describe("takeoff headroom recovery", () => {
  it("steps out from under a solid ceiling to a cell with headroom", async () => {
    const cells = grass();
    cells["5,66,5"] = { name: "oak_planks", boundingBox: "block" };
    cells["6,64,5"] = { name: "dirt", boundingBox: "block" };
    const { bot, position, dug } = fakeBot(cells);
    expect(evaluateStepJump(bot, goal).ok).toBe(false);
    expect(await recoverTakeoffHeadroom(bot, goal)).toBe("moved");
    expect(Math.floor(position.x) !== 5 || Math.floor(position.z) !== 5).toBe(true);
    expect(dug).toEqual([]);
    expect(evaluateStepJump(bot, goal)).not.toMatchObject({
      reason: "no two-block headroom at takeoff",
    });
  });

  it("clears a single leaf overhead when every neighbour is covered too", async () => {
    const cells = grass();
    for (const [x, z] of [
      [5, 5],
      [4, 5],
      [6, 5],
      [5, 4],
      [5, 6],
    ]) {
      cells[`${x},66,${z}`] = { name: "spruce_leaves", boundingBox: "block" };
    }
    const { bot, position, dug } = fakeBot(cells);
    expect(await recoverTakeoffHeadroom(bot, goal)).toBe("cleared");
    expect(dug).toEqual(["spruce_leaves@5,66,5"]);
    expect(position.x).toBe(5.5);
    expect(evaluateStepJump(bot, goal)).not.toMatchObject({
      reason: "no two-block headroom at takeoff",
    });
  });

  it("never digs a non-leaf ceiling and reports none when boxed in", async () => {
    const cells = grass();
    for (const [x, z] of [
      [5, 5],
      [4, 5],
      [6, 5],
      [5, 4],
      [5, 6],
    ]) {
      cells[`${x},66,${z}`] = { name: "oak_planks", boundingBox: "block" };
    }
    const { bot, dug } = fakeBot(cells);
    expect(await recoverTakeoffHeadroom(bot, goal)).toBe("none");
    expect(dug).toEqual([]);
  });

  it("never digs player-placed (persistent) leaves", async () => {
    const cells = grass();
    for (const [x, z] of [
      [5, 5],
      [4, 5],
      [6, 5],
      [5, 4],
      [5, 6],
    ]) {
      cells[`${x},66,${z}`] = {
        name: "oak_leaves",
        boundingBox: "block",
        props: { persistent: true },
      };
    }
    const { bot, dug } = fakeBot(cells);
    expect(await recoverTakeoffHeadroom(bot, goal)).toBe("none");
    expect(dug).toEqual([]);
  });

  it("leaves the open-sky one-block jump unchanged", () => {
    const cells = grass();
    cells["6,64,5"] = { name: "dirt", boundingBox: "block" };
    const { bot } = fakeBot(cells);
    const decision = evaluateStepJump(bot, goal);
    expect(decision.ok).toBe(true);
  });
});
