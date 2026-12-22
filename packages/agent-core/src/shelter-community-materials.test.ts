/** A community citizen who chooses to build a shelter must be able to get the materials for it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@civ/shared";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const worlds: OfflinePhysicalWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

describe("community shelter from an empty inventory", () => {
  it("places every shelter block near trees while the model keeps choosing to build", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const config = loadConfig({
      DEMO_PROFILE: "none",
      HUMAN_DIRECTIVES_ENABLED: "false",
      LLM_ENABLED: "true",
      LLM_COOLDOWN_MS: "0",
      COMMUNITIES_JSON: JSON.stringify([
        { id: "north", memberIds: ["gpt-a"] },
        { id: "south", memberIds: ["claude-a"] },
      ]),
    });
    const w = new OfflinePhysicalWorld({ config });
    worlds.push(w);
    // The choice under test: a brain that decides to build, in the shape a model returns.
    w.manager["cognitionFor"] = () => ({
      name: "always-build",
      decide: async () => ({ goal: "build_shelter", priority: 1, reason: "I want a shelter" }),
    });
    const fx = w.bodies.get("gpt-a")!;
    fx.bot.food = 20;
    for (let i = 0; i < 24; i++)
      for (let h = 0; h < 2; h++)
        w.world.blocks.set(`${(i % 8) - 4},${64 + h},${-12 - Math.floor(i / 8) * 3}`, "oak_log");
    expect(fx.items).toEqual([]);

    const placed = (name: string) => fx.stats.placed.filter((p) => p.name === name).length;
    // Floor 12, walls 18, roof 12; a worksite table may stand beside the one inside.
    const built = () =>
      placed("oak_planks") >= 42 &&
      placed("oak_door") === 1 &&
      placed("chest") === 1 &&
      placed("crafting_table") >= 1;
    for (let tick = 0; tick < 200 && !built(); tick++) await w.tick(["gpt-a"]);

    expect({
      planks: placed("oak_planks"),
      door: placed("oak_door"),
      chest: placed("chest"),
    }).toEqual({ planks: 42, door: 1, chest: 1 });
    // Nothing was handed over: the citizen dug the wood itself.
    expect(fx.stats.digs.filter((name) => name === "oak_log").length).toBeGreaterThanOrEqual(10);
  }, 120_000);
});
