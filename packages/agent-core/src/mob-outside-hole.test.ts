/** A citizen in a closed hole opened it 50 times in one run beside a waiting zombie, which got in the end. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closedIn } from "@civ/minecraft-adapter";
import { field, landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import { EventBus } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";

let world: LandWorld | undefined;
let store: CivilizationStore | undefined;
afterEach(() => {
  world?.close();
  store?.close();
  vi.restoreAllMocks();
});

/** Two deep in earth with a lid on, and one mob at a height. */
async function leave(mobY: number | undefined, action = "wander", tick = 15_000) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  world = landWorld(
    field((x, y, z) => {
      if (x === 0 && z === 0 && (y === 61 || y === 62)) return "air";
      return y > 63 ? "air" : y >= 55 ? "dirt" : "stone";
    }),
    [0.5, 61, 0.5],
  );
  const { bot } = world;
  Object.assign(bot, { time: { timeOfDay: tick } });
  Object.assign(bot, { inventory: { slots: [], items: () => [] }, equip: async () => undefined });
  expect(closedIn(bot)).toBe(true);
  const abort = new AbortController();
  const dig = vi.spyOn(bot, "dig").mockImplementation(async () => abort.abort());
  const position = { x: 2.5, y: mobY ?? 0, z: 0.5 };
  const mob = { id: 9, name: "zombie", type: "hostile", hostile: true, distance: 3.6, position };
  const ctx = {
    bot,
    signal: abort.signal,
    body: {
      position: () => bot.entity.position,
      nearbyEntities: () => (mobY === undefined ? [] : [mob]),
    },
  } as unknown as SkillContext;
  store = new CivilizationStore(":memory:");
  const plan = {
    ...{ action, task: "explore", goal: "explore", source: "llm" as const },
    ...{ reason: "test", priority: 1 },
  };
  const result = await executePlan(ctx, plan, store, new EventBus());
  return { result, opened: dig.mock.calls.length > 0 };
}

describe("work elsewhere, chosen in a closed hole", () => {
  it("leaves the hole shut while a mob stands outside, and says why", async () => {
    const { result, opened } = await leave(64);
    expect(opened).toBe(false);
    expect(result).toMatchObject({
      success: false,
      code: "TARGET_UNREACHABLE",
      error: expect.stringMatching(/a zombie is 4 blocks away outside/),
    });
  });

  it("comes out by day all the same, and also to go home", async () => {
    expect((await leave(64, "wander", 6_000)).opened).toBe(true);
    world?.close();
    store?.close();
    expect((await leave(undefined, "goHome")).opened).toBe(true);
  });

  it.each([
    ["no mob is near", undefined],
    ["the mob is in a cave below", 57],
  ])("opens it when %s", async (_when, y) => {
    expect((await leave(y)).opened).toBe(true);
  });
});
