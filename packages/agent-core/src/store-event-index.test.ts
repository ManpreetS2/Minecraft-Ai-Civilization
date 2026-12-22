/**
 * A long run slowed steadily: newest-event reads sorted the whole events table on every decision.
 */
import { describe, expect, it } from "vitest";
import { createEvent } from "@civ/shared";
import { CivilizationStore } from "./store.js";

type Db = {
  prepare(sql: string): { all(...args: unknown[]): Array<{ detail: string }> };
};

describe("newest-event reads", () => {
  it.each([
    "SELECT * FROM events ORDER BY timestamp DESC LIMIT ?",
    "SELECT * FROM events ORDER BY timestamp DESC, id DESC LIMIT ?",
  ])("walk an index instead of sorting every event: %s", (sql) => {
    const store = new CivilizationStore(":memory:");
    const db = (store as unknown as { db: Db }).db;
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(10)
      .map((row) => row.detail)
      .join("; ");
    expect(plan).toContain("USING INDEX idx_events_newest");
    expect(plan).not.toContain("TEMP B-TREE");
    store.close();
  });

  it("still returns the newest events oldest first", () => {
    const store = new CivilizationStore(":memory:");
    for (const second of [3, 1, 2]) {
      const event = createEvent("TaskCompleted", { second }, "citizen_atlas");
      store.appendEvent({ ...event, timestamp: `2026-01-01T00:00:0${second}.000Z` });
    }
    expect(store.listEventsAscending(2).map((e) => e.payload.second)).toEqual([2, 3]);
    store.close();
  });
});
