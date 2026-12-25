/** What a community shelter leaves behind: a usable chest, one completion record, a report line, a sound door. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, loadConfig } from "@civ/shared";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint } from "@civ/minecraft-knowledge";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { ensureRunTables } from "./run-record.js";
import { runReport } from "./run-report.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const worlds: OfflinePhysicalWorld[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Project = {
  status: string;
  site: { x: number; y: number; z: number };
  session: { failures: string[] };
};
type Cell = { x: number; y: number; z: number };

/** Two communities, or none; gpt-a (north) keeps choosing to build, with oak growing nearby. */
function setup(databasePath?: string, communities = true) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: "0",
    ...(communities && {
      COMMUNITIES_JSON: JSON.stringify([
        { id: "north", memberIds: ["gpt-a"] },
        { id: "south", memberIds: ["claude-a"] },
      ]),
    }),
  });
  const w = new OfflinePhysicalWorld({ config, databasePath });
  worlds.push(w);
  w.manager["cognitionFor"] = () => ({
    name: "always-build",
    decide: async () => ({ goal: "build_shelter", priority: 1, reason: "I want a shelter" }),
  });
  const fx = w.bodies.get("gpt-a")!;
  fx.bot.food = 20;
  for (let i = 0; i < 24; i++)
    for (let h = 0; h < 2; h++)
      w.world.blocks.set(`${(i % 8) - 4},${64 + h},${-12 - Math.floor(i / 8) * 3}`, "oak_log");

  const north = communityPhysicalState(w.store).forCitizen("gpt-a");
  const project = () => {
    const saved = north.loadConstructionProject();
    return saved ? (JSON.parse(saved) as Project) : undefined;
  };
  const events = (type: string) =>
    (
      w.store.db.prepare("SELECT citizen_id, payload FROM events WHERE type=?").all(type) as Array<{
        citizen_id: string;
        payload: string;
      }>
    ).map((row) => ({
      citizenId: row.citizen_id,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
    }));
  const tick = () => w.tick(["gpt-a"]);
  const until = async (done: () => boolean, ticks = 240) => {
    for (let t = 0; t < ticks && !done(); t++) await tick();
  };
  const placed = (name: string) => fx.stats.placed.filter((p) => p.name === name);
  const chests = (citizen: string) =>
    communityPhysicalState(w.store)
      .forCitizen(citizen)
      .accessibleAssets()
      .filter((asset) => asset.kind === "chest");
  return { w, fx, project, events, tick, until, placed, chests };
}

/** Where the starter shelter puts a block of this role, from the planned site (facing south). */
function planned(site: Cell, role: "door" | "chest"): Cell {
  const blueprint = getBlueprint(BASIC_SHELTER_ID)!;
  const expanded = expandBlueprint(blueprint, {}, "south", ["chest", "crafting_table"]);
  const block = expanded.blocks.find((entry) => entry.role === role)!;
  return { x: site.x + block.dx, y: site.y + block.dy, z: site.z + block.dz };
}

const cellKey = (c: Cell) => `${c.x},${c.y},${c.z}`;

describe("a community's own shelter", () => {
  it("registers the placed chest to its placer and community, records completion once, and can be deposited into", async () => {
    const { w, fx, project, events, tick, until, placed, chests } = setup();
    await until(() => project()?.status === "COMPLETED");
    expect(project()?.status).toBe("COMPLETED");

    const chest = placed("chest")[0]!.position;
    expect(chests("gpt-a").map((a) => a.key)).toEqual([physicalBlockKey("overworld", chest)]);
    expect(chests("claude-a")).toEqual([]);
    // Its own shelter's chest is its own: a member of the same group may not use it.
    const audit = { actor: "orchestrator-config" as const, reason: "test" };
    w.store.removeCommunityMember("south", "claude-a", audit);
    w.store.addCommunityMember("north", "claude-a", audit);
    expect(communityPhysicalState(w.store).forCitizen("claude-a").usableChests()).toEqual([]);

    for (let t = 0; t < 4; t++) await tick();
    const completed = events("ConstructionCompleted");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.citizenId).toBe("gpt-a");
    expect(completed[0]!.payload.visibility).toEqual({ class: "actor_private" });

    const held = () =>
      fx.items.filter((i) => i.name.endsWith("_planks")).reduce((n, i) => n + i.count, 0);
    if (!held()) fx.items.push({ name: "oak_planks", type: 0, count: 4, slot: 20, metadata: null });
    fx.ctx.citizenId = "gpt-a";
    const deposit = await executePlan(
      fx.ctx,
      {
        goal: "deposit",
        task: "deposit",
        action: "depositItems",
        source: "llm",
        reason: "store it",
        priority: 1,
      },
      w.store,
      new EventBus(),
    );
    expect(deposit).toMatchObject({ success: true });
  }, 120_000);

  it("does not register a chest the citizen found already standing", async () => {
    const { w, project, until, placed, chests } = setup();
    await until(() => project() !== undefined);
    w.world.blocks.set(cellKey(planned(project()!.site, "chest")), "chest");
    await until(() => project()?.status === "COMPLETED");
    expect(placed("chest")).toEqual([]);
    expect(chests("gpt-a")).toEqual([]);
  }, 120_000);
});

/** Makes the server hang every door gpt-a places the wrong way, for the first `times` doors. */
function hangDoorsBackwards(s: ReturnType<typeof setup>, times: number) {
  const place = s.fx.bot.placeBlock.bind(s.fx.bot);
  let done = 0;
  s.fx.bot.placeBlock = async (...args: Parameters<typeof place>) => {
    await place(...args);
    const last = s.fx.stats.placed.at(-1)!;
    if (last.name === "oak_door" && done < times) {
      done += 1;
      s.w.world.doors.get(cellKey(last.position))!.facing = "north";
    }
  };
}

describe("a shelter door that faces the wrong way", () => {
  it("is taken down by the citizen who hung it and hung again", async () => {
    const s = setup();
    hangDoorsBackwards(s, 1);
    await s.until(() => s.project()?.status === "COMPLETED");
    expect(s.project()?.status).toBe("COMPLETED");
    expect(s.events("ActionFailed").map((e) => e.payload.code)).toContain("VERIFY_FAILED");
    expect(s.placed("oak_door")).toHaveLength(2);
    expect(s.fx.stats.digs.filter((name) => name === "oak_door")).toHaveLength(1);
    const door = s.placed("oak_door")[1]!.position;
    expect(s.w.world.doors.get(cellKey(door))?.facing).toBe("south");
  }, 120_000);

  it("fails every build that hangs it while it stays wrong", async () => {
    const s = setup();
    hangDoorsBackwards(s, Infinity);
    const outcomes: Array<boolean | undefined> = [];
    for (let t = 0; t < 240 && outcomes.length < 3; t++) {
      const before = s.placed("oak_door").length;
      await s.tick();
      if (s.placed("oak_door").length > before)
        outcomes.push(s.w.citizens.get("gpt-a")!.lastOutcome?.success);
    }
    expect(outcomes).toEqual([false, false, false]);
    expect(s.project()?.status).not.toBe("COMPLETED");
    expect(s.events("ConstructionCompleted")).toEqual([]);
  }, 120_000);

  it("is left alone when someone else hung it, and the build reports failure", async () => {
    const s = setup();
    await s.until(() => s.project() !== undefined);
    const door = planned(s.project()!.site, "door");
    const state = { facing: "north", open: false };
    for (const cell of [door, { ...door, y: door.y + 1 }]) {
      s.w.world.blocks.set(cellKey(cell), "oak_door");
      s.w.world.doors.set(cellKey(cell), state);
    }
    await s.until(() => s.events("ActionFailed").some((e) => e.payload.code === "ACCESS_DENIED"));
    expect(s.events("ActionFailed").some((e) => e.payload.code === "ACCESS_DENIED")).toBe(true);
    expect(s.fx.stats.digs).not.toContain("oak_door");
    expect(s.project()?.status).not.toBe("COMPLETED");
  }, 120_000);

  it("is left alone when it replaced a door this citizen had hung correctly", async () => {
    const s = setup();
    await s.until(() => s.placed("oak_door").length === 1);
    await s.tick();
    expect(s.project()?.status).not.toBe("COMPLETED");
    const door = s.placed("oak_door")[0]!.position;
    const state = { facing: "north", open: false };
    for (const cell of [door, { ...door, y: door.y + 1 }])
      s.w.world.doors.set(cellKey(cell), state);
    await s.until(() => s.events("ActionFailed").some((e) => e.payload.code === "ACCESS_DENIED"));
    expect(s.events("ActionFailed").some((e) => e.payload.code === "ACCESS_DENIED")).toBe(true);
    expect(s.fx.stats.digs).not.toContain("oak_door");
  }, 120_000);
});

describe("the run report's shelter of a citizen without a group", () => {
  function reported() {
    const dir = mkdtempSync(join(tmpdir(), "civ-shelters-"));
    dirs.push(dir);
    const path = join(dir, "civ.sqlite");
    const s = setup(path, false);
    ensureRunTables(s.w.store);
    s.w.store.db
      .prepare("INSERT INTO run_segments (run_id, started_at, manifest) VALUES ('r', ?, ?)")
      .run(
        "2000-01-01T00:00:00.000Z",
        JSON.stringify({ runId: "r", citizens: [{ id: "gpt-a", name: "Atlas", community: null }] }),
      );
    return { s, section: () => runReport(path).split("## Shelters\n")[1]!.split("\n\n## ")[0]! };
  }

  it("says none, partial or complete, by the citizen's name", async () => {
    const { s, section } = reported();
    expect(section()).toBe("Atlas: none");
    await s.until(() => s.placed("oak_planks").length >= 3);
    expect(section()).toMatch(/^Atlas: partial \(\d+ of \d+ planned blocks/);
    await s.until(() => s.w.store.getSettlement().shelterComplete);
    expect(section()).toBe("Atlas: complete (1)");
  }, 120_000);

  it("reads the citizen's own construction record where there is one", () => {
    const { s, section } = reported();
    const save = (project: object) =>
      communityPhysicalState(s.w.store)
        .forCitizen("gpt-a")
        .saveConstructionProject(JSON.stringify({ blueprintId: BASIC_SHELTER_ID, ...project }));
    save({ status: "BUILDING", placed: 7, total: 40 });
    expect(section()).toBe("Atlas: partial (7 of 40 planned blocks in place when last checked)");
    save({ status: "COMPLETED", placed: 40, total: 40 });
    expect(section()).toBe("Atlas: complete (1)");
  });
});

describe("the run report's shelters", () => {
  it("says complete, partial or none for each community", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-shelters-"));
    dirs.push(dir);
    const path = join(dir, "civ.sqlite");
    const s = setup(path);
    ensureRunTables(s.w.store);
    s.w.store.db
      .prepare("INSERT INTO run_segments (run_id, started_at, manifest) VALUES ('r', ?, ?)")
      .run(
        "2000-01-01T00:00:00.000Z",
        JSON.stringify({
          runId: "r",
          citizens: [
            { id: "gpt-a", name: "A", community: "north" },
            { id: "claude-a", name: "B", community: "south" },
          ],
        }),
      );
    const section = () => runReport(path).split("## Shelters")[1]!.split("\n## ")[0]!;
    expect(section()).toContain("north: none");
    expect(section()).toContain("south: none");

    await s.until(() => s.placed("oak_planks").length >= 3);
    expect(section()).toMatch(/north: partial \(\d+ of \d+/);
    await s.until(() => s.project()?.status === "COMPLETED");
    expect(section()).toContain("north: complete");
    expect(section()).toContain("south: none");
  }, 120_000);
});
