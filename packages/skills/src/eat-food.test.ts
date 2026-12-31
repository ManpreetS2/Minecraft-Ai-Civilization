import { describe, expect, it } from "vitest";
import { eatFood, eatUntilFed } from "./inventory.js";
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

describe("eatUntilFed", () => {
  const meal = (name: string, held: number, hunger: number) => {
    const state = { food: hunger, held };
    const bot = {
      get food() {
        return state.food;
      },
      inventory: { items: () => (state.held ? [{ name, count: state.held }] : []) },
      equip: async () => undefined,
      consume: async () => {
        state.held -= 1;
        state.food = Math.min(20, state.food + 3);
      },
    };
    return { state, ctx: { bot } as unknown as SkillContext };
  };

  it("eats on until lost health can come back, and keeps the rest", async () => {
    const { ctx, state } = meal("porkchop", 8, 11);
    expect(await eatUntilFed(ctx)).toMatchObject({ success: true, data: { food: 20 } });
    expect(state).toEqual({ food: 20, held: 5 });
  });

  it("succeeds with the little it has", async () => {
    const { ctx, state } = meal("porkchop", 1, 3);
    expect(await eatUntilFed(ctx)).toMatchObject({ success: true });
    expect(state).toEqual({ food: 6, held: 0 });
  });

  it("takes one of a food that harms", async () => {
    const { ctx, state } = meal("rotten_flesh", 5, 3);
    await eatUntilFed(ctx);
    expect(state.held).toBe(4);
  });
});
