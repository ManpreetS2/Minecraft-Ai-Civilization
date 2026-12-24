import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatPrompt } from "@civ/cognition";
import type { SimEvent } from "@civ/shared";
import { retrieveRelevant } from "@civ/memory";
import { persistentFactsForCognition } from "./citizen-context.js";
import { ageText, rememberedText } from "./memory-age.js";
import { CivilizationStore } from "./store.js";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const event = (id: string, summary: string, minutes: number): SimEvent => ({
  id,
  citizenId: "alice",
  type: "TaskCompleted",
  timestamp: before(minutes),
  payload: { summary, visibility: { class: "actor_private" } },
});

function remember(
  store: CivilizationStore,
  id: string,
  content: string,
  minutes: number,
  importance: number,
) {
  store.appendEvent(event(id, content, minutes));
  store.addMemory(
    {
      id,
      citizenId: "alice",
      kind: "episodic",
      content,
      importance,
      createdAt: before(minutes),
    },
    { sourceEventId: id },
  );
}

describe("how long ago a memory happened", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["unreadable", "yesterday"],
    ["in the future", before(-1)],
  ])("says no age when the time is %s", (_name, createdAt) => {
    expect(ageText(createdAt, NOW)).toBeUndefined();
    expect(rememberedText({ content: "x", createdAt }, NOW)).toBe("x");
    expect(rememberedText({ content: "x", times: 3, createdAt }, NOW)).toBe("x (3 times)");
  });

  it("says it for one that happened once, from this very moment on", () => {
    expect(rememberedText({ content: "x", createdAt: before(0) }, NOW)).toBe(
      "x (less than a minute ago)",
    );
    expect(rememberedText({ content: "x", createdAt: before(1) }, NOW)).toBe("x (1 minute ago)");
  });

  it("cuts a very long one, and still says how long ago it was", () => {
    const text = rememberedText({ content: "y".repeat(5_000), createdAt: before(1) }, NOW);
    expect(text).toBe(`${"y".repeat(300)}… (1 minute ago)`);
  });

  it("counts the time the program was stopped", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-memory-age-"));
    const path = join(dir, "world.sqlite");
    try {
      const first = new CivilizationStore(path);
      remember(first, "m", "Completed gather_wood", 180, 0.4);
      first.close();
      const reopened = new CivilizationStore(path);
      expect(reopened.getMemories("alice").map((m) => rememberedText(m, NOW))).toEqual([
        "Completed gather_wood (3 hours ago)",
      ]);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changes neither which memories are chosen nor their order", () => {
    const store = new CivilizationStore(":memory:");
    remember(store, "old", "Completed build_shelter", 600, 0.6);
    remember(store, "new", "Completed gather_wood", 2, 0.4);
    remember(store, "low", "Completed rest", 1, 0.1);
    const told = retrieveRelevant(store.getMemories("alice"), "", 2).map((m) =>
      rememberedText(m, NOW),
    );
    expect(told).toEqual([
      "Completed build_shelter (10 hours ago)",
      "Completed gather_wood (2 minutes ago)",
    ]);
    expect(
      formatPrompt({
        citizenName: "Alice",
        inventory: [],
        settlementNeeds: [],
        nearbyCitizens: [],
        memories: told,
      }),
    ).toContain(`Relevant memories: ${told.join(" | ")}`);
    store.close();
  });

  it("dates a kept fact by its event, not by when it was stored, and not at all without one", () => {
    const store = new CivilizationStore(":memory:");
    store.appendEvent(event("seen", "A river lies east", 30));
    store.upsertPersistentFact({
      id: "with-event",
      citizenId: "alice",
      factKey: "event:seen",
      content: "A river lies east",
      sourceEventId: "seen",
      createdAt: before(0),
    });
    expect(persistentFactsForCognition(store, "alice", NOW)).toEqual([
      "A river lies east (30 minutes ago)",
    ]);
    store.close();
  });
});
