import { describe, expect, it } from "vitest";
import {
  cellKey,
  movedEnough,
  nearbyOffsets,
  recoveryAttempts,
  shouldBlacklistTarget,
  TargetBlacklist,
} from "./path-recovery.js";

describe("path recovery helpers", () => {
  it("detects lack of progress", () => {
    expect(movedEnough({ x: 0, y: 64, z: 0 }, { x: 0.1, y: 64, z: 0 }, 0.35)).toBe(false);
    expect(movedEnough({ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, 0.35)).toBe(true);
  });

  it("blacklists a cell temporarily", () => {
    const list = new TargetBlacklist();
    const tree = { x: 10.2, y: 72, z: 4.8 };
    list.mark(tree, 1000, 0);
    expect(list.has(tree, 100)).toBe(true);
    expect(list.has(tree, 2000)).toBe(false);
  });

  it("offers adjacent fallback offsets", () => {
    const offsets = nearbyOffsets(1);
    expect(offsets.length).toBe(8);
    expect(cellKey({ x: 1.4, y: 70, z: 1.4 })).toBe("1,70,1");
  });

  it("builds a short recovery sequence and blacklists failed movement codes", () => {
    const attempts = recoveryAttempts({ x: 10, y: 70, z: 4 }, 2, 3);
    expect(attempts[0]).toEqual({ x: 10, y: 70, z: 4, range: 2 });
    expect(attempts[1]?.range).toBeGreaterThan(2);
    expect(attempts.length).toBe(5);
    expect(attempts.some((attempt) => attempt.y !== 70)).toBe(false);
    const extended = recoveryAttempts({ x: 10, y: 70, z: 4 }, 2, 3, {});
    expect(extended[0]).toEqual({ x: 10, y: 70, z: 4, range: 2 });
    expect(extended[1]?.range).not.toBeGreaterThan(4);
    expect(extended.some((attempt) => attempt.y === 71)).toBe(true);
    expect(extended.some((attempt) => attempt.y === 69)).toBe(true);
    expect(extended.length).toBeGreaterThan(5);
    const climb = recoveryAttempts({ x: 10, y: 70, z: 4 }, 2, 3, { climb: true });
    expect(climb.some((attempt) => attempt.y === 69)).toBe(false);
    expect(climb.some((attempt) => attempt.y === 70)).toBe(true);
    expect(climb[0]?.range).toBe(2);
    const noDrop = recoveryAttempts({ x: 10, y: 70, z: 4 }, 2, 3, { noDrop: true });
    expect(noDrop.some((attempt) => attempt.y === 69)).toBe(false);
    expect(shouldBlacklistTarget("TIMEOUT")).toBe(true);
    expect(shouldBlacklistTarget("NAV_NO_INITIAL_PROGRESS")).toBe(true);
    expect(shouldBlacklistTarget("BLOCK_NOT_FOUND")).toBe(false);
  });
});

describe("TargetBlacklist.markEscalating", () => {
  it("doubles the exclusion on each repeat failure and caps it", () => {
    const list = new TargetBlacklist();
    const pos = { x: -7, y: 82, z: 17 };
    const t0 = 1_000_000;
    expect(list.markEscalating(pos, 25_000, t0)).toBe(25_000);
    expect(list.markEscalating(pos, 25_000, t0 + 30_000)).toBe(50_000);
    expect(list.markEscalating(pos, 25_000, t0 + 90_000)).toBe(100_000);
    // Not retried within the longer window: a 30 s gap after the second failure is still excluded.
    expect(list.has(pos, t0 + 30_000 + 40_000)).toBe(true);
    for (let i = 0; i < 30; i += 1) list.markEscalating(pos, 25_000, t0);
    expect(list.markEscalating(pos, 25_000, t0)).toBe(30 * 60_000);
  });

  it("tracks each target separately", () => {
    const list = new TargetBlacklist();
    list.markEscalating({ x: 1, y: 64, z: 1 }, 25_000, 0);
    list.markEscalating({ x: 1, y: 64, z: 1 }, 25_000, 0);
    expect(list.markEscalating({ x: 9, y: 64, z: 9 }, 25_000, 0)).toBe(25_000);
  });
});
