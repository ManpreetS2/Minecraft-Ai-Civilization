import { describe, expect, it } from "vitest";
import type { BodyObservation } from "@civ/shared";
import { planCitizen } from "../../../packages/agent-core/src/planner.js";

const obs = (over: Partial<BodyObservation> = {}): BodyObservation => ({
  username: "B",
  connected: true,
  spawned: true,
  health: 20,
  food: 6,
  inventory: [{ name: "bread", count: 1 }],
  players: [],
  nearby: [],
  supportsAttributedHunt: false,
  ...over,
});

describe("construction vs survival priority (additive)", () => {
  it("CS-1 low hunger with held food plans eatFood before construction actions", () => {
    const p = planCitizen({
      citizenId: "citizen_builder",
      observation: obs(),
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
        needs: ["NEED_SHELTER"],
      },
      assignedNeeds: ["NEED_SHELTER"],
      workRole: "build",
      constructionProject: {
        id: "proj1",
        structureType: "shelter",
        status: "active",
        origin: { x: 0, y: 64, z: 0 },
        placed: 0,
        total: 10,
      },
    });
    expect(p.action).toBe("eatFood");
  });
});