import { createEvent, loadConfig } from "@civ/shared";
import { describe, expect, it } from "vitest";
import { buildCitizenContextPack } from "./citizen-context.js";
import { CivilizationStore } from "./store.js";

describe("bulletin measurement", () => {
  it("records tokens and omissions without adding events or changing the bulletin", () => {
    const store = new CivilizationStore(":memory:");
    const config = loadConfig({});
    for (let i = 0; i < 20; i++)
      store.appendEvent(
        createEvent("TaskCompleted", {
          summary: `job ${i} ${"x".repeat(60)}`,
          visibility: { class: "world_public" },
        }),
      );
    const eventsBefore = store.listEventsAscending(400).length;
    const keys: string[] = [];
    const setMeta = store.setMeta.bind(store);
    store.setMeta = (key, value) => {
      if (key.startsWith("bulletin_measurement:")) keys.push(key);
      setMeta(key, value);
    };

    const options = { store, config, citizenId: "citizen_atlas", deferDelivery: true };
    const first = buildCitizenContextPack(options);
    const second = buildCitizenContextPack(options);

    expect(second.bulletin.text).toBe(first.bulletin.text);
    expect(store.listEventsAscending(400)).toHaveLength(eventsBefore);
    expect(keys).toHaveLength(2);
    const record = JSON.parse(store.getMeta(keys[0]!)!);
    expect(record.estimatedTokens).toBe(first.bulletin.estimatedTokens);
    expect(record.lines).toBe(first.bulletin.lines.length);
    expect(
      Object.values(record.omittedByReason as Record<string, number>).reduce((a, b) => a + b, 0),
    ).toBe(first.bulletin.excluded.length);
    expect(first.bulletin.excluded.length).toBeGreaterThan(0);
    store.close();
  });
});
