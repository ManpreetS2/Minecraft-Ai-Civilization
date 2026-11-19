import { describe, expect, it } from "vitest";
import type { BodyObservation, SettlementState } from "@civ/shared";
import { planCitizen } from "./planner.js";

const emptySettlement = (): SettlementState => ({
  id: "settlement_first",
  name: "First Settlement",
  food: 0,
  wood: 0,
  stone: 0,
  beds: 0,
  housingCapacity: 0,
  tools: 0,
  shelterComplete: false,
  needs: ["NEED_FOOD"],
});

const obs = (over: Partial<BodyObservation> = {}): BodyObservation => ({
  username: "Atlas",
  connected: true,
  spawned: true,
  health: 20,
  food: 20,
  inventory: [],
  players: [],
  nearby: [],
  ...over,
});

describe("planner food-search backoff (Day 2)", () => {
  it("stops spinning acquire_food after FOOD_NOT_FOUND and tries fishing when possible", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 6,
        inventory: [{ name: "fishing_rod", count: 1 }],
        position: { x: -1043.5, y: 63, z: 981.5 },
      }),
      settlement: emptySettlement(),
      assignedNeeds: [],
      visibleShores: [{ stand: { x: -1043, y: 63, z: 980 }, water: { x: -1044, y: 62, z: 980 } }],
      lastOutcome: {
        task: "acquire_food",
        action: "gatherFood",
        success: false,
        code: "FOOD_NOT_FOUND",
        streak: 3,
      },
    });
    expect(planned.action).toBe("fishShore");
    expect(planned.target).toEqual({ x: -1043, y: 63, z: 980 });
  });

  it("observes honestly when food search is exhausted and fishing is unavailable", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({ food: 6, inventory: [] }),
      settlement: emptySettlement(),
      assignedNeeds: [],
      lastOutcome: {
        task: "acquire_food",
        action: "gatherFood",
        success: false,
        code: "FOOD_NOT_FOUND",
        streak: 3,
      },
    });
    expect(planned.action).toBe("observeNearby");
    expect(planned.reason).toMatch(/exhausted/i);
  });

  it("routes to huntAnimal when animals become visible after food-search backoff", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 6,
        inventory: [],
        nearby: [{ id: 1, name: "cow", type: "mob", hostile: false, position: { x: 1, y: 64, z: 1 }, distance: 4 }],
      }),
      settlement: emptySettlement(),
      assignedNeeds: [],
      lastOutcome: {
        task: "acquire_food",
        action: "gatherFood",
        success: false,
        code: "FOOD_NOT_FOUND",
        streak: 3,
      },
    });
    expect(planned.action).toBe("huntAnimal");
    expect(planned.item).toBe("cow");
    expect(planned.reason).toMatch(/animals/i);
  });

  it("does not plan smeltItem without a known furnace, even with raw food and fuel", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 10,
        inventory: [
          { name: "beef", count: 1 },
          { name: "coal", count: 1 },
        ],
      }),
      settlement: emptySettlement(),
      assignedNeeds: [],
    });
    expect(planned.action).not.toBe("smeltItem");
  });

  it("plans smeltItem when a furnace is known and jungle_planks fuel is held", () => {
    const settlement = emptySettlement();
    settlement.workstations = {
      craftingTables: [],
      chests: [],
      furnaces: [{ x: 3, y: 64, z: 3 }],
    };
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 10,
        inventory: [
          { name: "beef", count: 1 },
          { name: "jungle_planks", count: 4 },
        ],
      }),
      settlement,
      assignedNeeds: [],
    });
    expect(planned.action).toBe("smeltItem");
    expect(planned.item).toBe("beef");
    expect(planned.target).toEqual({ x: 3, y: 64, z: 3 });
  });

  it("backs off smeltItem after repeated WORKSTATION_UNAVAILABLE even with a known furnace", () => {
    const settlement = emptySettlement();
    settlement.workstations = {
      craftingTables: [],
      chests: [],
      furnaces: [{ x: 3, y: 64, z: 3 }],
    };
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: obs({
        food: 10,
        inventory: [
          { name: "beef", count: 1 },
          { name: "coal", count: 1 },
        ],
      }),
      settlement,
      assignedNeeds: [],
      lastOutcome: {
        task: "smelt_item",
        action: "smeltItem",
        success: false,
        code: "WORKSTATION_UNAVAILABLE",
        streak: 3,
        retryable: true,
      },
    });
    expect(planned.action).not.toBe("smeltItem");
  });
});
