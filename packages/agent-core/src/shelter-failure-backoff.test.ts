/** Repeated identical shelter failures (missing planks) must hand off to gathering, not spin. */
import { afterEach, describe, expect, it } from "vitest";
import { EventBus, type BodyObservation, type SettlementState } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { lastOutcomeFrom } from "./task-recovery.js";
import type { LastOutcome } from "./planner.js";
import { createProductionHarness, stubNavOk } from "./construction-production-harness.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

const shelterPlan: PlannedTask = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter",
  source: "planner",
  reason: "shelter",
  priority: 1,
};

const settlement: SettlementState = {
  id: "settlement_first",
  name: "First Settlement",
  food: 0,
  wood: 0,
  stone: 0,
  beds: 0,
  housingCapacity: 0,
  tools: 0,
  shelterComplete: false,
  needs: ["NEED_HOUSING"],
};

const observation: BodyObservation = {
  username: "Atlas",
  connected: true,
  spawned: true,
  health: 20,
  food: 20,
  inventory: [],
  players: [],
  nearby: [],
};

describe("repeated identical shelter failures", () => {
  it("never re-issues buildShelter after the same missing-material failure", async () => {
    setNavigationBackend(stubNavOk() as unknown as NavigationBackend);
    const store = new CivilizationStore(":memory:");
    try {
      const harness = createProductionHarness({ inventory: [] });
      harness.seedPad({ x: 100, y: 70, z: 100 }, 30, 30, 70);
      harness.ctx.citizenId = "citizen_atlas";
      Object.assign(harness.ctx.bot, { entities: {} });

      let last: LastOutcome | undefined;
      let plan = shelterPlan;
      const issued: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        issued.push(plan.action);
        const result = await executePlan(harness.ctx, plan, store, new EventBus());
        if (plan.action === "buildShelter") {
          // Truthful: failure is reported, nothing was placed.
          expect(result.success).toBe(false);
          expect(harness.placeRequests).toEqual([]);
        }
        last = lastOutcomeFrom(plan, result, last);
        plan = planCitizen({
          citizenId: "citizen_atlas",
          observation,
          settlement,
          assignedNeeds: ["NEED_HOUSING"],
          workRole: "build",
          lastOutcome: last,
        });
        // The planner must not hand back the identical failing step.
        expect(plan.action).not.toBe("buildShelter");
        if (plan.action !== "buildShelter") break;
      }
      expect(issued.filter((a) => a === "buildShelter").length).toBeLessThanOrEqual(1);
      expect(plan.action).toBe("mineBlock");
      expect(plan.task).toBe("gather_wood");
    } finally {
      store.close();
    }
  });

  it("keeps backing off to gathering at streak >= 3 with the same failure", () => {
    for (const streak of [1, 3, 27]) {
      const planned = planCitizen({
        citizenId: "citizen_atlas",
        observation,
        settlement,
        assignedNeeds: ["NEED_HOUSING"],
        workRole: "build",
        lastOutcome: {
          task: "build_shelter",
          action: "buildShelter",
          success: false,
          code: "ITEM_NOT_FOUND",
          error: "Cannot place oak_planks; none in inventory",
          item: "oak_planks",
          streak,
          retryable: true,
        },
      });
      expect(planned.action).toBe("mineBlock");
      expect(planned.task).toBe("gather_wood");
    }
  });
});
