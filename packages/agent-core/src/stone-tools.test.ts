/** On a real server a citizen with logs and sticks asked for a stone pickaxe all night: nothing made the wooden one first. */
import { afterEach, expect, it, vi } from "vitest";
import { EventBus, loadConfig } from "@civ/shared";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

let world: OfflinePhysicalWorld | undefined;
afterEach(async () => {
  await world?.close();
  vi.restoreAllMocks();
});

function setup() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    COMMUNITIES_JSON: JSON.stringify([{ id: "north", memberIds: ["gpt-a", "gpt-b"] }]),
  });
  world = new OfflinePhysicalWorld({ config, count: 2 });
  const fx = world.bodies.get("gpt-a")!;
  fx.ctx.citizenId = "gpt-a";
  const slots = fx.bot.inventory.slots as unknown[];
  for (const [slot, name, count] of [
    [20, "oak_planks", 12],
    [21, "stick", 6],
  ] as const) {
    const stack = {
      name,
      type: fx.bot.registry.itemsByName[name]!.id,
      count,
      slot,
      metadata: null,
    };
    (fx.items as unknown[]).push(stack);
    slots[slot] = stack;
  }
  const run = (over: Partial<PlannedTask>) =>
    executePlan(
      fx.ctx,
      {
        goal: "craft_tools",
        task: "craft_tools",
        action: "craftItem",
        source: "llm",
        reason: "tools",
        priority: 1,
        ...over,
      },
      world!.store,
      new EventBus(),
    );
  return { fx, run, blocks: world.world.blocks };
}

it("makes a wooden pickaxe on the way to a stone one", async () => {
  const { fx, run, blocks } = setup();
  for (let i = 0; i < 6; i += 1) blocks.set(`${4 + i},64,3`, "stone");
  const result = await run({ item: "stone_pickaxe" });
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(fx.count("wooden_pickaxe")).toBe(1);
  expect(fx.count("stone_pickaxe")).toBe(1);
}, 60_000);

it("lets the reflex close a hole, and nothing but the citizen's own choice go home", async () => {
  const { fx, run } = setup();
  const reflex = { goal: "survive", source: "reflex" as const };
  // This body cannot walk, so it is stopped at once: past the question who chose it.
  fx.ctx.signal = AbortSignal.abort();
  expect(await run({ ...reflex, task: "take_cover", action: "takeCover" })).toMatchObject({
    code: "CANCELLED",
  });
  fx.ctx.signal = undefined;
  expect(await run({ ...reflex, task: "go_home", action: "goHome" })).toMatchObject({
    code: "ACCESS_DENIED",
  });
  expect(await run({ goal: "go_home", task: "go_home", action: "goHome" })).toMatchObject({
    code: "HOME_MISSING",
  });
}, 30_000);
