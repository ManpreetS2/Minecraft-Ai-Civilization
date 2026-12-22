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
});
