import { describe, expect, it } from "vitest";
import { eatFood } from "./inventory.js";
import type { SkillContext } from "./context.js";

function makeCtx(opts: { aborted?: boolean; eats: boolean }) {
  let count = 2;
  const state = { food: 5, equipCalls: 0 };
  const bot = {
    get food() {
      return state.food;
    },
    inventory: { items: () => [{ name: "bread", count }] },
    equip: async () => {
      state.equipCalls += 1;
    },
    consume: async () => {
      if (opts.eats) {
        count -= 1;
        state.food += 5;
      }
    },
  };
  const controller = new AbortController();
  if (opts.aborted) controller.abort();
  return { ctx: { bot, signal: controller.signal } as unknown as SkillContext, state };
}

describe("eatFood", () => {
  it("reports verified consumption", async () => {
    const { ctx } = makeCtx({ eats: true });
    const result = await eatFood(ctx);
    expect(result.success).toBe(true);
    if (result.success)
      expect(result.data).toMatchObject({ item: "bread", food: 10, consumed: true });
  });

  it("reports unverified consumption truthfully", async () => {
    const { ctx } = makeCtx({ eats: false });
    const result = await eatFood(ctx);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.consumed).toBe(false);
  });

  it("does not cancel an eat that is already running when shutdown aborts the signal", async () => {
    const { ctx, state } = makeCtx({ aborted: true, eats: true });
    const result = await eatFood(ctx);
    expect(state.equipCalls).toBe(1);
    expect(result.success).toBe(true);
  });
});
