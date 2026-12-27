import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEvent } from "@civ/shared";
import { CivilizationStore } from "./store.js";

describe("CivilizationStore", () => {
  // A new file, written and opened again: it waits for the disk eight times, which took over 5 s on a busy Windows machine.
  it("seeds five citizens and restores them", { timeout: 20_000 }, () => {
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

  it("keeps older distinct memories when one failure repeats all day", () => {
    const store = new CivilizationStore(":memory:");
    const remember = (content: string, importance: number, minute: number, about?: string) => {
      const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
      const event = createEvent(
        "TaskCompleted",
        { summary: content, visibility: { class: "actor_private" } },
        "citizen_atlas",
      );
      event.timestamp = at;
      store.appendEvent(event);
      store.addMemory(
        {
          id: `m-${minute}`,
          citizenId: "citizen_atlas",
          kind: "episodic",
          content,
          importance,
          createdAt: at,
          relatedCitizenId: about,
        },
        { sourceEventId: event.id },
      );
    };
    remember("Completed build_shelter", 0.6, 0);
    remember("Completed gather_wood", 0.4, 1);
    for (let i = 2; i < 60; i++) remember("Task eat failed: No edible item in inventory", 0.4, i);
    remember("Hello", 0.4, 60, "citizen_maya");
    remember("Hello", 0.4, 61, "citizen_theo");
    const read = store.getMemories("citizen_atlas");
    expect(read.map((m) => m.content)).toEqual([
      "Completed build_shelter",
      "Hello",
      "Hello",
      "Task eat failed: No edible item in inventory",
      "Completed gather_wood",
    ]);
    // The latest of the repeats is the one kept.
    expect(read[3]!.id).toBe("m-59");
    expect(read.map((m) => m.times)).toEqual([undefined, undefined, undefined, 58, undefined]);
    store.close();
  });

  it("gives failures that differ only in numbers one place, and different failures their own", () => {
    const store = new CivilizationStore(":memory:");
    let minute = 0;
    const remember = (content: string, type: "TaskFailed" | "ConversationOccurred") => {
      const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
      const event = createEvent(
        type,
        {
          [type === "TaskFailed" ? "summary" : "message"]: content,
          visibility: { class: "actor_private" },
        },
        "citizen_atlas",
      );
      event.timestamp = at;
      store.appendEvent(event);
      store.addMemory(
        {
          id: `m-${minute++}`,
          citizenId: "citizen_atlas",
          kind: "episodic",
          content,
          importance: 0.4,
          createdAt: at,
        },
        { sourceEventId: event.id },
      );
    };
    for (const name of ["333", "444"])
      store.upsertCitizen({
        id: `citizen_${name}`,
        name,
        minecraftUsername: name,
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "online",
      });
    const wood = "Task gather_wood failed: ";
    for (const text of [
      `${wood}goal unreachable near 1 64 -3`,
      `${wood}goal unreachable near -12 70 3.5`,
      `${wood}goal unreachable near 5 64 3`,
      // Another reason, another task, another item, a name with a digit: each is a different failure.
      `${wood}stuck heading to 5 64 3`,
      "Task mine_stone failed: goal unreachable near 5 64 3",
      "Task craft_tools failed: Need 3 stick",
      "Task craft_tools failed: Need 3 oak_planks",
      "Task give_item failed: You cannot see a citizen called Bot1",
      "Task give_item failed: You cannot see a citizen called Bot2",
      "Task give_item failed: You cannot see a citizen called 111",
      "Task give_item failed: You cannot see a citizen called 222",
      "Task give_item failed: 333 is too far away",
      "Task give_item failed: 444 is too far away",
      "Task sleep failed: home-1 is taken",
      "Task sleep failed: home-2 is taken",
    ])
      remember(text, "TaskFailed");
    // What a citizen said is never merged with other words.
    remember("Task x failed: 1", "ConversationOccurred");
    remember("Task x failed: 2", "ConversationOccurred");
    const read = store.getMemories("citizen_atlas").reverse();
    expect(read.map((m) => [m.id, m.times])).toEqual([
      ["m-2", 3],
      ...Array.from({ length: 14 }, (_, i) => i + 3).map((n) => [`m-${n}`, undefined]),
    ]);
    // The latest is told as it was, without claiming that the same place failed three times.
    expect(read[0]!.content).toBe(
      `${wood}goal unreachable near 5 64 3; the same happened with other numbers`,
    );
    expect(read[1]!.content).toBe(`${wood}stuck heading to 5 64 3`);
    store.close();
  });
});
