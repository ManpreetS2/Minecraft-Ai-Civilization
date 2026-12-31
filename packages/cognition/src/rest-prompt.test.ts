/** On a real server a local model chose rest 91 times out of 107: nothing in its prompt told it that it had rested. */
import { expect, it } from "vitest";
import { formatPrompt } from "./ollama.js";
import type { CognitionPrompt } from "./schema.js";

const prompt = (extra: Partial<CognitionPrompt> = {}) =>
  formatPrompt({
    citizenName: "Atlas",
    inventory: [],
    settlementNeeds: [],
    memories: [],
    nearbyCitizens: [],
    ...extra,
  });

it("tells how long the citizen has rested, and what it does not own", () => {
  expect(prompt()).not.toMatch(/chose rest|of your own|Settlement needs/);
  expect(prompt({ resting: { times: 1, minutes: 0 } })).toContain(
    "you chose rest once, for less than a minute so far",
  );
  expect(prompt({ resting: { times: 9, minutes: 2 } })).toContain(
    "you chose rest 9 times in a row, for about 2 minutes so far",
  );
  expect(prompt({ ownPlaces: [] })).toContain("You have no bed, chest or farm of your own.");
  expect(prompt({ ownShelter: null })).toContain("You have no shelter of your own yet.");
  const at = { name: "shelter", distance: 4.2, direction: "north-east" } as const;
  const shelter = { placed: 5, total: 44, finished: false, at };
  expect(prompt({ ownShelter: shelter })).toContain(
    "Your own shelter is not finished: 4 blocks north-east, 5 of 44 blocks are in place.",
  );
  expect(prompt({ ownShelter: { ...shelter, finished: true } })).toContain(
    "Your own shelter is finished: 4 blocks north-east. You are not shut in, so mobs can reach you.",
  );
  expect(prompt({ ownShelter: { ...shelter, finished: true }, closedIn: true })).not.toContain(
    "not shut in",
  );
  expect(prompt({ hunger: 20 })).toContain("Hunger: 20 of 20 (full: nothing can be eaten now)");
  expect(prompt({ hunger: 6 })).toContain("Hunger: 6 of 20 (20 is full, 0 is starving)");
  // Only where it is so: with lost health, and too hungry to get it back.
  const heals = "lost health comes back only at 18 or more";
  expect(prompt({ health: 5, hunger: 16 })).toContain(heals);
  expect(prompt({ health: 5, hunger: 18 })).not.toContain(heals);
  expect(prompt({ health: 20, hunger: 16 })).not.toContain(heals);
  expect(prompt({ settlementNeeds: ["wood"] })).toContain("Settlement needs: wood");
});
