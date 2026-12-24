import type { Bot } from "mineflayer";
import { describe, expect, it } from "vitest";
import { findBlock } from "./observe.js";
import type { SkillContext } from "./context.js";

function look(found: Array<{ x: number; y: number; z: number }>, unreachable: boolean) {
  const bot = {
    registry: { blocksByName: { stone: { id: 1 } } },
    findBlocks: () => found,
    blockAt: (position: object) => ({ name: "stone", position }),
  };
  const body = { unreachable: { has: () => unreachable } };
  return findBlock({ bot: bot as unknown as Bot, body } as unknown as SkillContext, ["stone"], 48);
}
const stone = { x: 1, y: 63, z: 1 };

describe("findBlock", () => {
  it("does not say there is none of a block it found but passed over", async () => {
    expect(await look([], false)).toMatchObject({
      code: "BLOCK_NOT_FOUND",
      error: "No stone within 48 blocks",
    });
    // The prompt lists what is in sight, so "no stone within 48 blocks" would contradict it.
    expect(await look([stone], true)).toMatchObject({
      code: "BLOCK_NOT_FOUND",
      error: "No stone that you can reach and may use found within 48 blocks",
    });
    expect(await look([stone], false)).toMatchObject({ success: true });
  });
});
