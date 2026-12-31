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

function plan(
  health: number,
  closedIn: boolean,
  llmGoal?: string,
  more: object = {},
  last?: string,
) {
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
      ...more,
    },
    lastOutcome: last ? ({ action: last, success: false } as never) : undefined,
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

  it("does not turn a citizen round on its way home, unless there was no way in", () => {
    expect(plan(20, false, "go_home").action).toBe("goHome");
    expect(plan(20, false, "go_home", {}, "goHome").action).toBe("flee");
  });

  it("is shut out from the bottom of a hole, when there is earth to do it with", () => {
    const dirt = { inventory: [{ name: "dirt", count: 1 }] };
    const hole = { inOpenHole: true };
    expect(plan(20, false, "gather_food", { ...hole, ...dirt })).toMatchObject({
      action: "takeCover",
      source: "reflex",
    });
    expect(plan(20, false, "gather_food", hole).action).toBe("flee");
    expect(plan(20, false, "gather_food", dirt).action).toBe("flee");
    // The cover did not close, as the zombie stands there: it is pushed off, and then the cover is tried again.
    const failed = plan(20, false, "gather_food", { ...hole, ...dirt }, "takeCover");
    expect(failed).toMatchObject({ action: "attack", source: "reflex" });
    expect(plan(20, false, "gather_food", { ...hole, ...dirt }, "attack").action).toBe("takeCover");
    const creeper = { nearby: [{ ...zombie, name: "creeper" }] };
    const beside = { ...hole, ...dirt, ...creeper };
    expect(plan(20, false, "gather_food", beside, "takeCover").action).toBe("flee");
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
