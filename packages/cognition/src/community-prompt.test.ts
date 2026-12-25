import { describe, expect, it } from "vitest";
import { formatPrompt } from "./ollama.js";

const base = {
  citizenName: "Atlas",
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
};

describe("the prompt's community line", () => {
  it("states the citizen's own community when there is one to state", () => {
    expect(formatPrompt({ ...base, community: "north" })).toContain("Your community: north");
    expect(formatPrompt(base)).not.toContain("Your community");
  });

  const members = (names: string[], community = "north") =>
    formatPrompt({ ...base, community, communityMembers: names })
      .split("\n")
      .find((line) => line.startsWith("Other members of your community: "));

  it("names the other members, or says there are none", () => {
    expect(members(["Maya", "Nia"])).toBe("Other members of your community: Maya, Nia");
    expect(members([])).toBe("Other members of your community: none");
  });

  it("keeps the names short: one line, a limited number, and how many were left out", () => {
    const line = members(Array.from({ length: 200 }, (_, i) => `N${i}\n${"x".repeat(200)}`))!;
    expect(line).toMatch(/ \(and 188 more not listed\)$/);
    expect(line.length).toBeLessThan(500);
  });

  it("says nothing of members to a citizen with no group", () => {
    expect(members(["Maya"], "none")).toBeUndefined();
    expect(formatPrompt({ ...base, communityMembers: ["Maya"] })).toBe(formatPrompt(base));
    expect(formatPrompt({ ...base, community: "none" })).not.toMatch(/member/i);
  });
});

describe("the prompt's inventory line", () => {
  const holding = (types: number) =>
    formatPrompt({ ...base, inventory: Array.from({ length: types }, (_, i) => `item${i} x1`) })
      .split("\n")
      .find((line) => line.startsWith("Inventory: "));

  it("says how many item types it left out", () => {
    expect(holding(15)).toMatch(/item11 x1 \(and 3 more item types not listed\)$/);
    expect(holding(13)).toMatch(/item11 x1 \(and 1 more item type not listed\)$/);
  });

  it("adds nothing when everything is listed", () => {
    expect(holding(12)).toMatch(/item11 x1$/);
    expect(holding(0)).toBe("Inventory: empty");
  });
});

describe("the prompt's own last-action receipt", () => {
  it("omits a receipt when no previous action is known", () => {
    expect(formatPrompt(base)).not.toContain("Your last chosen action receipt");
  });

  it("describes the executor's completed action and reported count", () => {
    const prompt = formatPrompt({
      ...base,
      lastChosenActionOutcome: {
        task: "gather_wood",
        action: "gatherWood",
        success: true,
        collected: 2,
      },
    });
    expect(prompt).toContain(
      "Your last chosen action receipt: gather_wood / gatherWood — completed; reported collected count: 2",
    );
  });

  it("labels automatic actions separately from the citizen's choice", () => {
    const prompt = formatPrompt({
      ...base,
      lastChosenActionOutcome: {
        task: "mine_stone",
        action: "mineBlock",
        success: false,
        code: "MISSING_TOOL",
      },
      lastAutomaticActionOutcome: {
        task: "eat",
        action: "eatFood",
        success: true,
        source: "reflex",
        count: 2,
      },
    });
    expect(prompt).toContain("Your last chosen action receipt: mine_stone / mineBlock");
    expect(prompt).toContain(
      "Automatic actions (not chosen by you) since your last chosen action: 2; latest [reflex]: eat / eatFood — completed",
    );
  });

  it("does not present incomplete physical work as a success", () => {
    expect(
      formatPrompt({
        ...base,
        lastChosenActionOutcome: {
          task: "build_shelter",
          action: "buildShelter",
          success: false,
          code: "INTERRUPTED",
        },
      }),
    ).toContain(
      "Your last chosen action receipt: build_shelter / buildShelter — did not complete; code: INTERRUPTED",
    );
  });

  it("presents a step of unfinished work as neither completed nor failed", () => {
    expect(
      formatPrompt({
        ...base,
        lastChosenActionOutcome: {
          task: "build_shelter",
          action: "buildShelter",
          success: true,
          unfinished: true,
        },
      }),
    ).toContain(
      "Your last chosen action receipt: build_shelter / buildShelter — in progress, not finished yet\n",
    );
  });

  it("keeps receipt labels on one bounded line", () => {
    const prompt = formatPrompt({
      ...base,
      lastChosenActionOutcome: {
        task: "explore\n" + "x".repeat(200),
        action: "wander",
        success: false,
        code: "PATH_BLOCKED\n",
        collected: -1,
      },
    });
    const line = prompt
      .split("\n")
      .find((text) => text.startsWith("Your last chosen action receipt:"));
    expect(line).toContain("wander — did not complete; code: PATH_BLOCKED");
    expect(line).not.toContain("x".repeat(80));
    expect(prompt).not.toContain("reported collected count");
  });
});
