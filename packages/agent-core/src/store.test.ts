import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CivilizationStore } from "./store.js";

describe("CivilizationStore", () => {
  it("seeds five citizens and restores them", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "test.sqlite");
    const store = new CivilizationStore(path);
    const first = store.getCitizens();
    expect(first.map((c) => c.name)).toEqual(["Atlas", "Ava", "Kai", "Maya", "Theo"]);
    const atlas = first.find((c) => c.name === "Atlas");
    if (!atlas) throw new Error("missing Atlas");
    atlas.status = "online";
    atlas.currentGoal = "gather_wood";
    atlas.lastKnownPosition = { x: 1, y: 64, z: 2 };
    store.upsertCitizen(atlas);
    store.close();

    const restored = new CivilizationStore(path);
    const again = restored.getCitizen("citizen_atlas");
    expect(again?.status).toBe("online");
    expect(again?.currentGoal).toBe("gather_wood");
    expect(again?.lastKnownPosition).toEqual({ x: 1, y: 64, z: 2 });
    restored.close();
  });

  it("safeRead returns closed instead of throwing after close", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "read.sqlite");
    const store = new CivilizationStore(path);
    expect(store.safeRead("settlement", () => store.getSettlement()).ok).toBe(true);
    store.close();
    expect(store.safeRead("settlement", () => store.getSettlement())).toEqual({
      ok: false,
      reason: "closed",
    });
  });

  it("distinguishes closed skips from unexpected write errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "closed.sqlite");
    const store = new CivilizationStore(path);
    expect(
      store.safeWrite("boom", () => {
        throw new Error("sqlite exploded");
      }),
    ).toEqual({ ok: false, reason: "error", error: expect.any(Error) });
    store.close();
    expect(store.isOpen()).toBe(false);
    expect(
      store.safeWrite("late", () => {
        throw new Error("should not run");
      }),
    ).toEqual({ ok: false, reason: "closed" });
    store.close();
  });

  it("records a Minecraft death once and keeps the identity deceased after reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "death.sqlite");
    const store = new CivilizationStore(path);
    const at = "2026-09-16T21:00:00.000Z";
    const pos = { x: 12, y: 64, z: -4 };
    expect(store.markDeceased("citizen_ava", at, pos)).toBe(true);
    expect(store.markDeceased("citizen_ava", at, pos)).toBe(false);
    const ava = store.getCitizen("citizen_ava");
    if (!ava) throw new Error("missing Ava");
    expect(ava.status).toBe("dead");
    expect(ava.diedAt).toBe(at);
    expect(ava.deathPosition).toEqual(pos);
    ava.status = "online";
    ava.reason = "should not revive";
    store.upsertCitizen(ava);
    expect(store.getCitizen("citizen_ava")?.status).toBe("dead");
    store.close();

    const restored = new CivilizationStore(path);
    const again = restored.getCitizen("citizen_ava");
    expect(again?.status).toBe("dead");
    expect(again?.diedAt).toBe(at);
    expect(restored.markDeceased("citizen_ava")).toBe(false);
    restored.close();
  });

  it("persists settlement project, workstations, and storage contents", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "project.sqlite");
    const store = new CivilizationStore(path);
    const settlement = store.getSettlement();
    settlement.projectJson = JSON.stringify({ id: "project_starter_shelter", status: "BUILDING" });
    settlement.workstations = {
      craftingTables: [{ x: 1, y: 64, z: 1 }],
      chests: [{ x: 2, y: 64, z: 2 }],
      furnaces: [],
    };
    settlement.storageContents = { oak_log: 4 };
    store.saveSettlement(settlement);
    store.close();
    const restored = new CivilizationStore(path);
    const again = restored.getSettlement();
    expect(again.projectJson).toContain("BUILDING");
    expect(again.workstations?.craftingTables[0]).toEqual({ x: 1, y: 64, z: 1 });
    expect(again.storageContents).toEqual({ oak_log: 4 });
    restored.close();
  });

  it("persists run metadata and directives", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "meta.sqlite");
    const store = new CivilizationStore(path);
    store.setMeta("runId", "run-abc");
    expect(store.getMeta("runId")).toBe("run-abc");
    store.saveDirective({
      id: "d1",
      targetIds: ["citizen_atlas"],
      mode: "DIRECTIVE",
      rawText: "Atlas get some wood",
      parsedIntent: "gather_wood",
      status: "ACTIVE",
      createdAt: new Date().toISOString(),
      outcomes: { citizen_atlas: "ACTIVE" },
    });
    expect(store.listDirectives()[0]?.parsedIntent).toBe("gather_wood");
    store.close();
  });

  it("safeWrite and safeRead refuse work after close without throwing", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-"));
    const path = join(dir, "safe.sqlite");
    const store = new CivilizationStore(path);
    expect(store.isOpen()).toBe(true);
    expect(store.safeWrite("meta", () => store.setMeta("k", "v"))).toEqual({ ok: true });
    expect(store.safeRead("meta", () => store.getMeta("k"))).toEqual({ ok: true, value: "v" });
    store.close();
    expect(store.isOpen()).toBe(false);
    expect(store.safeWrite("late", () => store.setMeta("k", "nope"))).toEqual({
      ok: false,
      reason: "closed",
    });
    expect(store.safeRead("late", () => store.getMeta("k"))).toEqual({
      ok: false,
      reason: "closed",
    });
    store.close();
  });
});
