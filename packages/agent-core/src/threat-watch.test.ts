import { afterEach, describe, expect, it, vi } from "vitest";
import { watchThreats } from "./threat-watch.js";

type Ent = { name: string; hostile: boolean; distance: number };

function fakeBody(entities: Ent[] = [], health = 20) {
  const state = { entities, health };
  return {
    state,
    body: {
      nearbyEntities: (max = 24) => state.entities.filter((e) => e.distance <= max),
      getBot: () => ({ health: state.health }),
    },
  };
}

describe("watchThreats", () => {
  afterEach(() => vi.useRealTimers());

  it("aborts a running action within one interval when a zombie closes in", () => {
    vi.useFakeTimers();
    const { body, state } = fakeBody();
    const abort = new AbortController();
    const watch = watchThreats(body, abort, undefined, 500);
    vi.advanceTimersByTime(2000);
    expect(abort.signal.aborted).toBe(false);
    state.entities = [{ name: "zombie", hostile: true, distance: 3 }];
    vi.advanceTimersByTime(500);
    expect(abort.signal.aborted).toBe(true);
    expect(watch.tripped).toBe(true);
    watch.stop();
  });

  it("does not abort with no hostile or only passive mobs", () => {
    vi.useFakeTimers();
    const { body } = fakeBody([
      { name: "cow", hostile: false, distance: 2 },
      { name: "zombie", hostile: true, distance: 6 },
    ]);
    const abort = new AbortController();
    const watch = watchThreats(body, abort, undefined, 500);
    vi.advanceTimersByTime(5000);
    expect(abort.signal.aborted).toBe(false);
    expect(watch.tripped).toBe(false);
    watch.stop();
  });

  it("uses the wider creeper radius", () => {
    vi.useFakeTimers();
    const { body } = fakeBody([{ name: "creeper", hostile: true, distance: 7 }]);
    const abort = new AbortController();
    watchThreats(body, abort, undefined, 500);
    vi.advanceTimersByTime(500);
    expect(abort.signal.aborted).toBe(true);
  });

  it("aborts when damage drops health below the threshold", () => {
    vi.useFakeTimers();
    const { body, state } = fakeBody([], 20);
    const abort = new AbortController();
    const watch = watchThreats(body, abort, undefined, 500);
    state.health = 15;
    vi.advanceTimersByTime(500);
    expect(abort.signal.aborted).toBe(false);
    state.health = 9;
    vi.advanceTimersByTime(500);
    expect(abort.signal.aborted).toBe(true);
    watch.stop();
  });
});
