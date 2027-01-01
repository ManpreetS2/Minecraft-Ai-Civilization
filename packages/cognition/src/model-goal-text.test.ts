/** What a model is told about goals: the facts, and no advice either way. */
import { describe, expect, it } from "vitest";
import { decisionSchemaFor, MODEL_GOALS } from "./goals.js";
import { DECISION_SYSTEM_PROMPT, OPENAI_DECISION_SCHEMA } from "./openai-responses.js";
import { CLAUDE_DECISION_SCHEMA } from "./routing/claude-messages.js";
import { formatPrompt } from "./ollama.js";
import { buildDeliberationMessages } from "./prompt.js";

describe("model goal text", () => {
  it.each([
    ["openai", OPENAI_DECISION_SCHEMA],
    ["claude", CLAUDE_DECISION_SCHEMA],
  ])("offers %s rest and states what leaving costs", (_name, schema) => {
    const goal = schema.properties.goal as { enum: readonly string[]; description?: string };
    expect(goal.enum).toEqual([...MODEL_GOALS]);
    expect(goal.enum).toEqual(expect.arrayContaining(["rest", "invite_citizen"]));
    expect(goal.description).toMatch(
      /leave_community: .*lose the use of what you placed.*can still gather, mine, craft, farm and build alone/,
    );
    expect(goal.description).toMatch(/join_community: [^.]*\. [^.]*except your own chests\./);
    expect(goal.description).toMatch(
      /leave_community: [^.]*except your own chests\. The chest of a home you claimed stays behind\./,
    );
    // There is no such storage to be kept out of.
    expect(goal.description).not.toMatch(/community storage/);
    expect(goal.description).not.toMatch(/should|avoid|recommend|careful|best|prefer/i);
  });

  it("says a citizen takes items out of its own chest, the only one it can", () => {
    const { description } = OPENAI_DECISION_SCHEMA.properties.goal as { description?: string };
    expect(description).toContain(
      "withdraw: take targetCount of targetResource back out of your own chest.",
    );
  });

  it("says what was made, so that a stick is not taken for a tool", () => {
    const made = { task: "craft_tools", action: "craftItem", success: true, made: "stick" };
    const text = formatPrompt({
      citizenName: "A",
      inventory: [],
      settlementNeeds: [],
      memories: [],
      nearbyCitizens: [],
      lastChosenActionOutcome: made,
    });
    expect(text).toContain("craft_tools / craftItem — completed; made: stick");
  });

  it("says what a failed choice was for and how often it has failed", () => {
    const text = formatPrompt({
      citizenName: "A",
      inventory: [],
      settlementNeeds: [],
      memories: [],
      nearbyCitizens: [],
      ownPlaces: [
        {
          name: "chest",
          distance: 1,
          direction: "west",
          contents: { dirt: 48 },
          hasFood: false,
        },
      ],
      lastChosenActionOutcome: {
        task: "withdraw",
        action: "withdrawItems",
        success: false,
        code: "ITEM_NOT_FOUND",
        named: "beef",
        failures: 3,
      },
    });
    expect(text).toContain(
      "withdraw (beef) / withdrawItems — did not complete; code: ITEM_NOT_FOUND; failed 3 times in a row",
    );
    expect(text).toContain("it held dirt x48; no food)");
  });

  it("says idle rest is allowed", () => {
    const source = buildDeliberationMessages.toString();
    expect(source).toContain("Idle rest is allowed when nothing urgent is happening.");
  });
});

describe("goals where there are no communities", () => {
  it.each([
    ["openai", OPENAI_DECISION_SCHEMA],
    ["claude", CLAUDE_DECISION_SCHEMA],
  ])(
    "%s: offers no community goal, rule or speech, and leaves the shared schema alone",
    (_n, schema) => {
      const before = JSON.stringify(schema);
      const solo = decisionSchemaFor(schema, {});
      expect(JSON.stringify(solo)).not.toMatch(
        /community|member|bulletin_line|contribute_to_project/,
      );
      expect(solo.properties.goal.enum).toContain("gather_wood");
      expect(solo.properties.goal.description).toContain("rest: do nothing");
      expect(JSON.stringify(schema)).toBe(before);
      expect(decisionSchemaFor(schema, { community: "none" })).toBe(schema);
    },
  );
});

describe("goals the runtime found impossible", () => {
  it.each([
    ["openai", OPENAI_DECISION_SCHEMA],
    ["claude", CLAUDE_DECISION_SCHEMA],
  ])("%s: leaves them and their facts out, and keeps everything else", (_n, schema) => {
    const unavailableGoals = ["leave_community", "invite_citizen", "contribute_to_project"];
    const left = decisionSchemaFor(schema, { community: "none", unavailableGoals });
    expect(left.properties.goal.enum).toEqual(
      MODEL_GOALS.filter((goal) => !unavailableGoals.includes(goal)),
    );
    expect(left.properties.goal.description).not.toMatch(/leave_community|invite_citizen/);
    // The rules for a non-member are still stated.
    expect(left.properties.goal.description).toMatch(
      /can still gather, mine, craft, farm and build alone.*needs an invitation/,
    );
    expect(left.properties.communication).toEqual(schema.properties.communication);
    expect(schema.properties.goal.enum).toEqual([...MODEL_GOALS]);

    const solo = decisionSchemaFor(schema, { unavailableGoals: ["give_item"] });
    expect(solo.properties.goal.description).toContain("withdraw: take targetCount");
    const chestless = decisionSchemaFor(schema, { unavailableGoals: ["withdraw"] });
    expect(JSON.stringify(chestless)).not.toContain("withdraw");
    expect(solo.properties.goal.enum).not.toContain("give_item");
    expect(JSON.stringify(solo)).not.toMatch(/community|member/);
  });
});

/** The control condition of the framing experiment. A neutral wording must be added beside it, not replace it. */
it("keeps the original survival wording unchanged", () => {
  expect(DECISION_SYSTEM_PROMPT).toMatch(
    /^You are a high-level advisor for one Minecraft citizen\. Choose exactly one allowlisted survival goal\./,
  );
  const prompt = {
    citizenName: "A",
    inventory: [],
    settlementNeeds: [],
    memories: [],
    nearbyCitizens: [],
  };
  expect(formatPrompt(prompt)).toMatch(/Choose the single most useful high-level goal\.$/);
});

describe("buildings for a community", () => {
  const schemas = [
    ["openai", OPENAI_DECISION_SCHEMA],
    ["claude", CLAUDE_DECISION_SCHEMA],
  ] as const;

  it.each(schemas)("%s: are not named unless the runtime says there are any", (_n, schema) => {
    expect(JSON.stringify(schema)).not.toMatch(/build_community_shelter|building made for/);
    expect(DECISION_SYSTEM_PROMPT).not.toContain("build_community_shelter");
    expect(decisionSchemaFor(schema, { community: "north" })).toBe(schema);
    const solo = decisionSchemaFor(schema, { groupBuildings: true });
    expect(solo).toEqual(decisionSchemaFor(schema, {}));
  });

  it.each(schemas)("%s: are offered as facts, without advice, where there are", (_n, schema) => {
    const on = decisionSchemaFor(schema, { community: "north", groupBuildings: true });
    const { goal } = on.properties;
    expect(goal.enum).toEqual([...MODEL_GOALS, "build_community_shelter"]);
    expect(goal.description).toMatch(
      /build_community_shelter: [^:]*If you leave, it stays with the community and you lose the use of it\. build_shelter builds your own, whose chest stays yours alone\./,
    );
    expect(goal.description!.match(/withdraw: /g)).toHaveLength(1);
    expect(goal.description).not.toMatch(/should|avoid|recommend|careful|best|prefer/i);
    const { goal: later } = decisionSchemaFor(schema, {
      community: "north",
      groupBuildings: true,
      unavailableGoals: ["build_community_shelter"],
    }).properties;
    expect(later.enum).toEqual([...MODEL_GOALS]);
    expect(later.description).not.toContain("build_community_shelter");
    expect(later.description).toContain("the chest of a building made for your community");
  });
});
