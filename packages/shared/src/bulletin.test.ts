import { describe, expect, it } from "vitest";
import { summarizeBulletinEvent } from "./bulletin.js";
import type { SimEvent } from "./events.js";

const event = (type: SimEvent["type"], payload: Record<string, unknown>): SimEvent => ({
  id: "e",
  type,
  timestamp: "2026-12-01T12:00:00.000Z",
  citizenId: "citizen_atlas",
  payload,
});

describe("the text of a bulletin line", () => {
  it("names the finished task when nothing else describes it", () => {
    // Bare, it would read as if the last chosen action had finished, next to a receipt saying it had not.
    expect(summarizeBulletinEvent(event("TaskCompleted", { task: "explore" }))).toBe(
      "TaskCompleted by citizen_atlas: explore",
    );
    expect(
      summarizeBulletinEvent(event("TaskCompleted", { task: "sleep", summary: "Completed sleep" })),
    ).toBe("TaskCompleted by citizen_atlas: Completed sleep");
  });

  it("does not add a task to other events", () => {
    expect(summarizeBulletinEvent(event("TaskStarted", { task: "explore" }))).toBe(
      "TaskStarted by citizen_atlas",
    );
  });
});
