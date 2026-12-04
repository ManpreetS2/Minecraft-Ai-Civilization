/**
 * V1 supported food paths — additive; no gifted supplies, no hunt food on stock bodies.
 */
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { planCitizen } from "../../../packages/agent-core/src/planner.js";
import { newStore, plan } from "../../c1-r22-food/test/harness.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("V1 food scenarios (additive)", () => {
  it("FS-1 natural berries: empty inventory gains food only from bush mining", async () => {
    const world = createSharedCraftWorld();
    world.blocks.set("3,64,3", "sweet_berry_bush");
    const fx = createMineflayerCraftFixture({ sharedWorld: world, start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const before = fx.totalItems();
    const r = await executePlan(
      fx.ctx,
      plan({ goal: "survive", task: "acquire_food", action: "gatherFood" }),
      newStore(),
      new EventBus(),
    );
    expect(before).toBe(0);
    expect(r.success).toBe(true);
    expect(fx.totalItems()).toBeGreaterThan(0);
  });

  it("FS-2 depleted locale: no bush, no animals credited, inventory unchanged", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    Object.assign(fx.ctx.body, {
      nearbyEntities: () => [{ id: 9, name: "cow", type: "mob", hostile: false, position: { x: 2, y: 64, z: 2 }, distance: 2 }],
    });
    fx.bot.entities["9"] = { id: 9, name: "cow", type: "mob", position: { x: 2, y: 64, z: 2, offset: (a: number, b: number, c: number) => ({ x: 2 + a, y: 64 + b, z: 2 + c }) } };
    setNavigationBackend(fx.nav);
    const r = await executePlan(
      fx.ctx,
      plan({ goal: "survive", task: "acquire_food", action: "gatherFood" }),
      newStore(),
      new EventBus(),
    );
    expect(r.success).toBe(false);
    expect(fx.totalItems()).toBe(0);
  });

  it("FS-3 planner with supportsAttributedHunt false does not select huntAnimal when only cows visible", () => {
    const p = planCitizen({
      citizenId: "citizen_atlas",
      observation: {
        username: "A",
        connected: true,
        spawned: true,
        food: 6,
        health: 20,
        inventory: [],
        players: [],
        nearby: [{ id: 1, name: "cow", type: "mob", hostile: false, position: { x: 2, y: 64, z: 2 }, distance: 3 }],
        supportsAttributedHunt: false,
      },
      settlement: {
        id: "s",
        name: "S",
        food: 0,
        wood: 0,
        stone: 0,
        beds: 0,
        housingCapacity: 0,
        tools: 0,
        shelterComplete: false,
        needs: ["NEED_FOOD"],
      },
      assignedNeeds: [],
    });
    expect(p.action).not.toBe("huntAnimal");
  });
});