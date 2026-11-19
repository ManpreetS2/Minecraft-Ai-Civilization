import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import {
  V1_ONE_CITIZEN_ROSTER,
  V1_ONE_V_ONE_ROSTER,
  V1_TWO_V_TWO_ROSTER,
  V1_MINECRAFT_USERNAME,
  composeV1DemoRoster,
  formatV1DemoComposition,
  validateV1DemoRoster,
  type V1DemoCitizen,
} from "./v1-demo-roster.js";

describe("V1 demo roster — locked compositions", () => {
  it("composes one_citizen smoke roster with count 1 and no five-citizen fallback", () => {
    const result = composeV1DemoRoster({
      mode: "one_citizen",
      executionKind: "offline_simulation",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.composition.citizenCount).toBe(1);
    expect(result.composition.requiredSimCitizenCount).toBe(1);
    expect(result.composition.roster).toEqual(V1_ONE_CITIZEN_ROSTER);
    expect(result.composition.executionDisplay).toMatch(/offline simulation/i);
    expect(result.composition.launchGuard).toBe("not_overridable");
    expect(formatV1DemoComposition(result.composition)).toContain("Citizen count: 1");
  });

  it("composes one_v_one as exactly one GPT and one Claude in two communities", () => {
    const result = composeV1DemoRoster({
      mode: "one_v_one",
      executionKind: "offline_simulation",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.composition.citizenCount).toBe(2);
    expect(result.composition.roster).toEqual(V1_ONE_V_ONE_ROSTER);
    const gpt = result.composition.roster.filter((c) => c.family === "gpt");
    const claude = result.composition.roster.filter((c) => c.family === "claude");
    expect(gpt).toHaveLength(1);
    expect(claude).toHaveLength(1);
    expect(result.composition.communities).toHaveLength(2);
    expect(new Set(result.composition.roster.map((c) => c.communityId)).size).toBe(2);
  });

  it("composes two_v_two as 2 GPT + 2 Claude with opposing communities", () => {
    const result = composeV1DemoRoster({
      mode: "two_v_two",
      executionKind: "future_live_trial",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.composition.citizenCount).toBe(4);
    expect(result.composition.roster).toEqual(V1_TWO_V_TWO_ROSTER);
    expect(result.composition.roster.filter((c) => c.family === "gpt")).toHaveLength(2);
    expect(result.composition.roster.filter((c) => c.family === "claude")).toHaveLength(2);
    expect(result.composition.executionDisplay).toMatch(/future live trial/i);
    expect(result.composition.executionDisplay).toMatch(/launch guard/i);
    const north = result.composition.roster.filter((c) => c.communityId === "north");
    const south = result.composition.roster.filter((c) => c.communityId === "south");
    expect(north.every((c) => c.family === "gpt")).toBe(true);
    expect(south.every((c) => c.family === "claude")).toBe(true);
  });

  it("requires valid unique Minecraft usernames on all locked rosters", () => {
    for (const roster of [V1_ONE_CITIZEN_ROSTER, V1_ONE_V_ONE_ROSTER, V1_TWO_V_TWO_ROSTER]) {
      const names = new Set<string>();
      for (const citizen of roster) {
        expect(V1_MINECRAFT_USERNAME.test(citizen.minecraftUsername)).toBe(true);
        expect(names.has(citizen.minecraftUsername.toLowerCase())).toBe(false);
        names.add(citizen.minecraftUsername.toLowerCase());
      }
    }
  });
});

describe("V1 demo roster — refusals", () => {
  it("refuses incomplete one_v_one (single family)", () => {
    const bad: V1DemoCitizen[] = [
      { citizenId: "gpt-a", minecraftUsername: "GPT_A", family: "gpt", communityId: "north" },
      { citizenId: "gpt-b", minecraftUsername: "GPT_B", family: "gpt", communityId: "south" },
    ];
    const result = composeV1DemoRoster({
      mode: "one_v_one",
      executionKind: "offline_simulation",
      roster: bad,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => /one GPT and one Claude/i.test(e))).toBe(true);
  });

  it("refuses duplicate identities and invalid usernames", () => {
    const dupId: V1DemoCitizen[] = [
      { citizenId: "gpt-a", minecraftUsername: "GPT_A", family: "gpt", communityId: "north" },
      { citizenId: "gpt-a", minecraftUsername: "GPT_B", family: "claude", communityId: "south" },
    ];
    expect(validateV1DemoRoster("one_v_one", dupId).ok).toBe(false);

    const badName: V1DemoCitizen[] = [
      { citizenId: "gpt-a", minecraftUsername: "GPT-A", family: "gpt", communityId: "north" },
      { citizenId: "claude-a", minecraftUsername: "Claude_A", family: "claude", communityId: "south" },
    ];
    const named = validateV1DemoRoster("one_v_one", badName);
    expect(named.ok).toBe(false);
    if (named.ok) return;
    expect(named.errors.some((e) => /invalid Minecraft username/i.test(e))).toBe(true);
  });

  it("refuses contradictory SIM_CITIZEN_COUNT and legacy five-citizen default", () => {
    const five = composeV1DemoRoster({
      mode: "one_v_one",
      executionKind: "offline_simulation",
      configuredSimCitizenCount: 5,
    });
    expect(five.ok).toBe(false);
    if (five.ok) return;
    expect(five.errors.some((e) => /SIM_CITIZEN_COUNT=5/i.test(e))).toBe(true);

    const mismatch = composeV1DemoRoster({
      mode: "two_v_two",
      executionKind: "offline_simulation",
      configuredSimCitizenCount: 2,
    });
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(mismatch.errors.some((e) => /contradicts mode/i.test(e))).toBe(true);
  });

  it("refuses launch-guard override flags", () => {
    const result = composeV1DemoRoster({
      mode: "one_citizen",
      executionKind: "future_live_trial",
      forbiddenLaunchOverrides: {
        bypassLaunchGuard: true,
        ALLOW_LIVE_LAUNCH: "yes",
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => /launch-guard override/i.test(e))).toBe(true);
    expect(result.errors.some((e) => /ALLOW_LIVE_LAUNCH/i.test(e))).toBe(true);
  });

  it("refuses mixed-family community in two_v_two", () => {
    const mixed: V1DemoCitizen[] = [
      { citizenId: "gpt-a", minecraftUsername: "GPT_A", family: "gpt", communityId: "north" },
      { citizenId: "claude-a", minecraftUsername: "Claude_A", family: "claude", communityId: "north" },
      { citizenId: "gpt-b", minecraftUsername: "GPT_B", family: "gpt", communityId: "south" },
      { citizenId: "claude-b", minecraftUsername: "Claude_B", family: "claude", communityId: "south" },
    ];
    const result = composeV1DemoRoster({
      mode: "two_v_two",
      executionKind: "offline_simulation",
      roster: mixed,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => /single-family/i.test(e))).toBe(true);
  });
});

describe("V1 demo roster — legacy compatibility", () => {
  it("does not change loadConfig SIM_CITIZEN_COUNT default of 5", () => {
    const cfg = loadConfig({ DEMO_PROFILE: "none" });
    expect(cfg.SIM_CITIZEN_COUNT).toBe(5);
    expect(cfg.DEMO_PROFILE).toBe("none");
  });

  it("does not treat DEMO_PROFILE=none as a V1 trial mode", () => {
    // Composition requires an explicit mode argument — env DEMO_PROFILE alone is not enough.
    const cfg = loadConfig({ DEMO_PROFILE: "none", SIM_CITIZEN_COUNT: "5" });
    expect(cfg.SIM_CITIZEN_COUNT).toBe(5);
    const refused = composeV1DemoRoster({
      mode: "one_v_one",
      executionKind: "offline_simulation",
      configuredSimCitizenCount: cfg.SIM_CITIZEN_COUNT,
    });
    expect(refused.ok).toBe(false);
  });
});
