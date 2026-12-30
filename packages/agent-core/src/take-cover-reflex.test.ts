/** A citizen under the ground is left there: running from a mob that cannot reach it would only open its cover. */
import { describe, expect, it } from "vitest";
import type { SettlementState } from "@civ/shared";
import { planCitizen } from "./planner.js";
import { detectThreat } from "./threat-watch.js";

const zombie = {
  id: 1,
  name: "zombie",
  hostile: true,
  distance: 2,
  position: { x: 2, y: 64, z: 0 },
};

function plan(health: number, closedIn: boolean, llmGoal?: string) {
  return planCitizen({
    citizenId: "citizen_atlas",
    observation: {
      username: "Atlas",
      connected: true,
      spawned: true,
      health,
      food: 20,
      closedIn,
      inventory: [],
      players: [],
      nearby: [zombie] as never,
    },
    settlement: { needs: [] } as unknown as SettlementState,
    assignedNeeds: [],
    modelDriven: true,
    llmGoal,
    llmReason: "night",
  });
}

describe("a mob beside a citizen", () => {
  it.each([20, 5])("is run from in the open at health %s, and not from under cover", (health) => {
    expect(plan(health, false).action).toBe("flee");
    expect(plan(health, true).action).not.toBe("flee");
  });

  it.each([20, 5])("does not displace the choice to take cover at health %s", (health) => {
    expect(plan(health, false, "take_cover")).toMatchObject({ action: "takeCover", source: "llm" });
  });

  it("stops work in the open, and not under cover", () => {
    const body = (block: object) => ({
      nearbyEntities: () => [zombie],
      getBot: () => ({
        health: 20,
        entity: { position: { x: 0.5, y: 60, z: 0.5 } },
        blockAt: () => block,
      }),
    });
    const open = { boundingBox: "empty", shapes: [] };
    const stone = { boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]] };
    const slab = { boundingBox: "block", shapes: [[0, 0, 0, 1, 0.5, 1]] };
    expect(detectThreat(body(open), 20)?.reason).toContain("zombie");
    expect(detectThreat(body(slab), 20)?.reason).toContain("zombie");
    expect(detectThreat(body(stone), 20)).toBeUndefined();
  });
});
