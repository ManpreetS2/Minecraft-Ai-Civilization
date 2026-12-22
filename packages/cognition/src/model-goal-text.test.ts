/** What a model is told about goals: the facts, and no advice either way. */
import { describe, expect, it } from "vitest";
import { MODEL_GOALS } from "./goals.js";
import { OPENAI_DECISION_SCHEMA } from "./openai-responses.js";
import { CLAUDE_DECISION_SCHEMA } from "./routing/claude-messages.js";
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
      /leave_community: .*non-member cannot gather, mine, craft, farm/,
    );
    expect(goal.description).not.toMatch(/should|avoid|recommend|careful|best|prefer/i);
  });

  it("says idle rest is allowed", () => {
    const source = buildDeliberationMessages.toString();
    expect(source).toContain("Idle rest is allowed when nothing urgent is happening.");
  });
});
