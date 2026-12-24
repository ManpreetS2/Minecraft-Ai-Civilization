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
    expect(goal.description).not.toMatch(/should|avoid|recommend|careful|best|prefer/i);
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
