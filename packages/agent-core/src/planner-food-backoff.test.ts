import { describe, expect, it, vi } from "vitest";
import { fail, ok, type BodyObservation, type SettlementState } from "@civ/shared";
import { planCitizen, type LastOutcome } from "./planner.js";
import { lastOutcomeFrom } from "./task-recovery.js";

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

  it("backs off huntAnimal after COMMAND_UNAVAILABLE instead of re-attacking visible prey", () => {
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
        task: "hunt_animal",
        action: "huntAnimal",
        success: false,
        code: "COMMAND_UNAVAILABLE",
        streak: 1,
      },
    });
    expect(planned.action).not.toBe("huntAnimal");
    expect(planned.task).not.toBe("hunt_animal");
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

it.each(["SMELT_FAILED", "PATH_BLOCKED"] as const)("keeps cooking backed off after %s and successful observations with unchanged inputs", (code) => {
  const input = {
    citizenId: "citizen_atlas",
    observation: obs({ food: 10, inventory: [{ name: "beef", count: 1 }, { name: "coal", count: 1 }] }),
    settlement: {
      ...emptySettlement(),
      needs: [],
      workstations: { craftingTables: [], chests: [], furnaces: [{ x: 3, y: 64, z: 3 }] },
    } satisfies SettlementState,
    assignedNeeds: [],
  };
  let lastOutcome: LastOutcome | undefined;
  const actions: string[] = [];
  for (let tick = 0; tick < 7; tick++) {
    const plan = planCitizen({ ...input, lastOutcome });
    actions.push(plan.action);
    const result = plan.action === "smeltItem" ? fail(code, "fixture cooking failure", 0, true) : ok({}, 0);
    lastOutcome = lastOutcomeFrom(plan, result, lastOutcome);
  }
  const alternative = code === "SMELT_FAILED" ? "observeNearby" : "mineBlock";
  expect(actions.slice(0, 4)).toEqual(["smeltItem", "smeltItem", "smeltItem", alternative]);
  expect(actions.slice(4)).not.toContain("smeltItem");

  // The failure survives the same serialization used by the per-citizen outcome store.
  const savedOutcome = JSON.parse(JSON.stringify(lastOutcome)) as LastOutcome;
  const otherFurnace = { x: 6, y: 64, z: 3 };
  expect(planCitizen({
    ...input, lastOutcome: savedOutcome,
    settlement: {
      ...input.settlement,
      workstations: {
        ...input.settlement.workstations,
        furnaces: [...input.settlement.workstations.furnaces, otherFurnace],
      },
    },
  })).toMatchObject({ action: "smeltItem", target: otherFurnace });

  const withInventory = (inventory: BodyObservation["inventory"]) => planCitizen({
    ...input, lastOutcome: savedOutcome, observation: { ...input.observation, inventory },
  });
  expect(withInventory([{ name: "coal", count: 1 }, { name: "beef", count: 1 }, { name: "cobblestone", count: 1 }]).action).not.toBe("smeltItem");
  expect(withInventory([{ name: "coal", count: 2 }, { name: "beef", count: 1 }]).action).not.toBe("smeltItem");
  expect(withInventory([{ name: "coal", count: 1 }, { name: "cod", count: 1 }]).action).not.toBe("smeltItem");
  expect(planCitizen({ ...input, lastOutcome: savedOutcome, observation: { ...input.observation, dimension: "the_nether" } }).action).toBe("smeltItem");
  const legacy = {
    ...savedOutcome,
    cookingFailures: savedOutcome.cookingFailures!.map((failure) => ({
      ...failure, conditions: JSON.stringify([null, 3, 64, 3, ["beef", 1], [["coal", 1]]]),
    })),
  };
  expect(planCitizen({ ...input, lastOutcome: legacy }).action).not.toBe("smeltItem");

  // A second citizen has its own outcome, so it can use the same furnace independently.
  expect(planCitizen({ ...input, citizenId: "citizen_maya" }).action).toBe("smeltItem");

  const now = vi.spyOn(Date, "now").mockReturnValue(savedOutcome.cookingFailures![0]!.retryAfter);
  try {
    const retry = planCitizen({ ...input, lastOutcome: savedOutcome });
    expect(retry.action).toBe("smeltItem");
    const cancelled = lastOutcomeFrom(retry, fail("CANCELLED", "owner stopped", 0, false), savedOutcome);
    expect(cancelled.cookingFailures).toEqual(savedOutcome.cookingFailures);
    const cooked = lastOutcomeFrom(retry, ok({ produced: 1 }, 0), savedOutcome);
    expect(cooked.cookingFailures).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});
