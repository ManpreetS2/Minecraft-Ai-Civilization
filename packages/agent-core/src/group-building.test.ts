/** A shelter a member chose to build for its group: real manager, executor and SQLite over a shared offline world. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CognitionPrompt } from "@civ/cognition";
import { BASIC_SHELTER_ID, getBlueprint, rotatedFootprint } from "@civ/minecraft-knowledge";
import { EventBus, loadConfig, type ActionResult, type Vec3 } from "@civ/shared";
import { impossibleGoals } from "./chosen-actions.js";
import { leaveByChoice } from "./community-config.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { ensureRunTables } from "./run-record.js";
import { runReport } from "./run-report.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const audit = { actor: "orchestrator-config" as const, reason: "group building test" };
const worlds: OfflinePhysicalWorld[] = [];
const dirs: string[] = [];
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Project = { status: string; site: Vec3; facing?: "south"; session: { extras: string[] } };
type Goal = "build_shelter" | "build_community_shelter" | "rest";

function savedFile() {
  const dir = mkdtempSync(join(tmpdir(), "civ-group-building-"));
  dirs.push(dir);
  return join(dir, "civ.sqlite");
}

/** gpt-a and gpt-b are north, claude-a and claude-b south. gpt-a keeps making the same choice, with oak nearby. */
function setup(setting: "true" | "false" | "unset" = "true", databasePath?: string) {
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: "0",
    ...(setting !== "unset" && { SIM_GROUP_BUILDINGS: setting }),
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", memberIds: ["gpt-a", "gpt-b"] },
      { id: "south", memberIds: ["claude-a", "claude-b"] },
    ]),
  });
  const w = new OfflinePhysicalWorld({ count: 4, config, databasePath });
  worlds.push(w);
  const mind = { goal: "build_community_shelter" as Goal };
  const prompts: CognitionPrompt[] = [];
  w.manager["cognitionFor"] = () => ({
    name: "one-choice",
    decide: async (prompt: CognitionPrompt) => {
      prompts.push(prompt);
      return { goal: mind.goal, priority: 1, reason: "I want this" };
    },
  });
  for (const fx of w.bodies.values()) fx.bot.food = 20;
  for (let i = 0; i < 48; i++)
    for (let h = 0; h < 2; h++)
      w.world.blocks.set(`${(i % 8) - 4},${64 + h},${-12 - Math.floor(i / 8) * 3}`, "oak_log");

  const of = (id: string) => communityPhysicalState(w.store).forCitizen(id);
  const project = (forGroup: boolean) => {
    const saved = of("gpt-a").loadConstructionProject(forGroup);
    return saved ? (JSON.parse(saved) as Project) : undefined;
  };
  const until = async (done: () => boolean, ticks = 300) => {
    for (let t = 0; t < ticks && !done(); t++) await w.tick(["gpt-a"]);
    expect(done()).toBe(true);
  };
  const build = async (goal: "build_shelter" | "build_community_shelter") => {
    mind.goal = goal;
    const forGroup = goal === "build_community_shelter";
    await until(() => project(forGroup)?.status === "COMPLETED");
  };
  const chests = () =>
    w.bodies
      .get("gpt-a")!
      .stats.placed.filter((p) => p.name === "chest")
      .map((p) => ({ x: p.position.x, y: p.position.y, z: p.position.z }));
  const usable = (id: string) =>
    of(id)
      .usableChests()
      .map((asset) => asset.key);
  const inside = ({ x, y, z }: Vec3) => {
    const key = `${x},${y},${z}`;
    if (!w.world.chests.has(key)) w.world.chests.set(key, {});
    return w.world.chests.get(key)!;
  };
  const give = (id: string, name: string, count: number) => {
    const fx = w.bodies.get(id)!;
    const type = (fx.bot.registry.itemsByName as Record<string, { id: number }>)[name]!.id;
    const slots = fx.bot.inventory.slots;
    const stack = { name, type, count, slot: slots.indexOf(null, 9), metadata: null };
    fx.items.push(stack);
    slots[stack.slot] = stack;
  };
  const act = async (
    id: string,
    goal: string,
    action: string,
    over: Partial<PlannedTask> = {},
  ): Promise<ActionResult> => {
    const { ctx } = w.bodies.get(id)!;
    ctx.citizenId = id;
    return executePlan(
      ctx,
      {
        goal,
        task: goal,
        action,
        source: "llm",
        reason: "chosen",
        priority: 1,
        ...over,
      } as PlannedTask,
      w.store,
      new EventBus(),
    );
  };
  const move = async (id: string, goal: "deposit" | "withdraw", item: string, count: number) => {
    const action = goal === "deposit" ? "depositItems" : "withdrawItems";
    const result = await act(id, goal, action, { item, count });
    return result.success ? "ok" : result.code;
  };
  return { w, of, mind, prompts, project, until, build, chests, usable, inside, give, act, move };
}
const key = (at: Vec3) => physicalBlockKey("overworld", at);
const rows = (w: OfflinePhysicalWorld, table: string) => {
  communityPhysicalState(w.store);
  return w.store.db.prepare(`SELECT * FROM ${table}`).all();
};

describe("a shelter built for the community", () => {
  it("has a chest that every member may use, its builder too, and nobody of another group", async () => {
    const t = setup();
    await t.build("build_community_shelter");
    const [chest] = t.chests();
    expect(t.chests()).toHaveLength(1);
    // Only the chest is shared, so nothing else that members could not use is put in it.
    expect(t.project(true)!.session.extras).not.toContain("crafting_table");
    for (const id of ["gpt-a", "gpt-b"]) expect(t.usable(id), id).toEqual([key(chest!)]);
    for (const id of ["claude-a", "claude-b"]) expect(t.usable(id), id).toEqual([]);

    t.give("gpt-b", "cobblestone", 8);
    expect(await t.move("gpt-b", "deposit", "cobblestone", 8)).toBe("ok");
    expect(t.inside(chest!).cobblestone).toBe(8);
    expect(await t.move("gpt-a", "withdraw", "cobblestone", 3)).toBe("ok");
    expect(await t.move("claude-a", "withdraw", "cobblestone", 1)).toBe("CONTAINER_NOT_FOUND");
    expect(t.inside(chest!).cobblestone).toBe(5);

    // Use only: another member may not take it down, pass it on or give it up.
    expect(t.of("gpt-b").accessibleAssets()).toEqual([]);
    expect(t.of("gpt-b").grantAsset(key(chest!), "claude-a")).toBe(false);
    expect(t.of("gpt-b").abandonAsset(key(chest!))).toBe(false);
    // contribute_to_project has nothing to work on, as before (#51).
    for (const id of ["gpt-a", "gpt-b"])
      expect(impossibleGoals(t.w.store, id, 4)).toContain("contribute_to_project");
  }, 180_000);

  it("is a second building beside the citizen's own shelter, whose chest stays private", async () => {
    const t = setup();
    await t.build("build_shelter");
    const [own] = t.chests();
    const started = () => (t.project(false) as unknown as { startedAt: string }).startedAt;
    const before = started();
    expect(rows(t.w, "community_building_projects")).toEqual([]);
    expect(t.usable("gpt-b")).toEqual([]);

    await t.build("build_community_shelter");
    const shared = t.chests()[1]!;
    expect(started()).toBe(before);
    expect(t.usable("gpt-b")).toEqual([key(shared)]);
    expect(t.usable("gpt-a").sort()).toEqual([key(own!), key(shared)].sort());

    const size = rotatedFootprint(getBlueprint(BASIC_SHELTER_ID)!.footprint, "south");
    const [a, b] = [t.project(false)!.site, t.project(true)!.site];
    expect(Math.abs(a.x - b.x) > size.width || Math.abs(a.z - b.z) > size.depth).toBe(true);

    // What the builder puts away goes into its own chest, and is told as such.
    t.give("gpt-a", "cobblestone", 4);
    expect(await t.move("gpt-a", "deposit", "cobblestone", 4)).toBe("ok");
    expect([t.inside(own!).cobblestone, t.inside(shared).cobblestone]).toEqual([4, undefined]);
    expect(await t.move("gpt-b", "withdraw", "cobblestone", 1)).toBe("ITEM_NOT_FOUND");
  }, 240_000);

  it("keeps clear of the ground of the builder's own shelter that is planned and not built", async () => {
    const t = setup();
    t.mind.goal = "build_shelter";
    await t.until(() => t.project(false) !== undefined);
    t.mind.goal = "build_community_shelter";
    await t.until(() => t.project(true) !== undefined);
    const size = rotatedFootprint(getBlueprint(BASIC_SHELTER_ID)!.footprint, "south");
    const [a, b] = [t.project(false)!.site, t.project(true)!.site];
    expect(Math.abs(a.x - b.x) > size.width || Math.abs(a.z - b.z) > size.depth).toBe(true);
    await t.build("build_community_shelter");
    await t.build("build_shelter");
    expect(t.usable("gpt-b")).toHaveLength(1);
  }, 240_000);

  it("refuses whoever leaves, the builder too, and serves those who remain or join", async () => {
    const t = setup();
    await t.build("build_community_shelter");
    const [chest] = t.chests();
    t.inside(chest!).cobblestone = 9;
    leaveByChoice(t.w.store, "gpt-a");
    expect(t.usable("gpt-a")).toEqual([]);
    expect(await t.move("gpt-a", "withdraw", "cobblestone", 1)).toBe("CONTAINER_NOT_FOUND");
    expect(await t.move("gpt-b", "withdraw", "cobblestone", 2)).toBe("ok");
    leaveByChoice(t.w.store, "claude-a");
    t.w.store.addCommunityMember("north", "claude-a", audit);
    expect(await t.move("claude-a", "withdraw", "cobblestone", 2)).toBe("ok");
    t.w.store.addCommunityMember("south", "gpt-a", audit);
    for (const id of ["gpt-a", "claude-b"]) expect(t.usable(id), id).toEqual([]);
    expect(t.inside(chest!).cobblestone).toBe(5);
  }, 180_000);

  it("is closed to everyone once its community has no members", async () => {
    const t = setup();
    await t.build("build_community_shelter");
    const [chest] = t.chests();
    t.inside(chest!).cobblestone = 9;
    for (const id of ["gpt-a", "gpt-b"]) leaveByChoice(t.w.store, id);
    for (const id of ["gpt-a", "gpt-b", "claude-a", "claude-b"]) {
      expect(t.usable(id), id).toEqual([]);
      expect(await t.move(id, "withdraw", "cobblestone", 1), id).toBe("CONTAINER_NOT_FOUND");
    }
    expect(t.inside(chest!).cobblestone).toBe(9);
  }, 180_000);

  it.each([undefined, "south"])(
    "keeps its chest for the community when the builder leaves as it is placed, joining %s",
    async (joins) => {
      const t = setup();
      const { bot } = t.w.bodies.get("gpt-a")!;
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (...args: Parameters<typeof place>) => {
        await place(...args);
        if (t.chests().length !== 1 || !t.w.store.getCommunityDirectory().communityOf("gpt-a"))
          return;
        bot.placeBlock = place;
        leaveByChoice(t.w.store, "gpt-a");
        if (joins) t.w.store.addCommunityMember(joins, "gpt-a", audit);
      };
      await t.until(() => t.chests().length === 1);
      const [chest] = t.chests();
      expect(t.usable("gpt-b")).toEqual([key(chest!)]);
      for (const id of ["gpt-a", "claude-a"]) expect(t.usable(id), id).toEqual([]);
      t.inside(chest!).cobblestone = 3;
      expect(await t.move("gpt-b", "withdraw", "cobblestone", 1)).toBe("ok");
      expect(await t.move("gpt-a", "withdraw", "cobblestone", 1)).toBe("CONTAINER_NOT_FOUND");
    },
    180_000,
  );

  it("shares no chest that the builder did not put there itself for it", async () => {
    const t = setup();
    await t.until(() => t.project(true) !== undefined);
    expect(t.usable("gpt-b")).toEqual([]);
    const elsewhere = { x: 60, y: 64, z: 60 };
    t.of("gpt-a").registerAsset("chest", "overworld", elsewhere);
    await t.build("build_community_shelter");
    expect(t.usable("gpt-b")).toEqual([key(t.chests()[0]!)]);
    expect(t.usable("gpt-a")).toContain(key(elsewhere));
  }, 180_000);
});

describe("who may start a building for a community", () => {
  const start = (t: ReturnType<typeof setup>, id: string, over: Partial<PlannedTask> = {}) =>
    t.act(id, "build_community_shelter", "buildCommunityShelter", over);

  it.each(["unset", "false"] as const)("is nobody with the setting %s", async (setting) => {
    const t = setup(setting);
    expect(await start(t, "gpt-a")).toMatchObject({ success: false, code: "UNSUPPORTED_ACTION" });
    expect(rows(t.w, "community_building_projects")).toEqual([]);
    expect(rows(t.w, "community_building_chests")).toEqual([]);
  });

  it("is only a member, and only by its own choice", async () => {
    const t = setup();
    expect((await start(t, "gpt-a", { source: "planner" })).success).toBe(false);
    leaveByChoice(t.w.store, "gpt-a");
    expect(await start(t, "gpt-a")).toMatchObject({ success: false, code: "ACCESS_DENIED" });
    expect(() => t.of("gpt-a").saveConstructionProject("{}", true)).toThrow();
    expect(rows(t.w, "community_building_projects")).toEqual([]);
  });
});

describe("a withdrawal with no chest to take from", () => {
  it.each([
    ["unset", "You know of no chest of your own here"],
    ["true", "You know of no chest here that you may use"],
  ] as const)("says with the setting %s: %s", async (setting, error) => {
    const t = setup(setting);
    const result = await t.act("gpt-a", "withdraw", "withdrawItems", { item: "oak_log", count: 1 });
    expect(result).toMatchObject({ success: false, error });
  });
});

describe("what a citizen is told of buildings for its community", () => {
  const ask = async (t: ReturnType<typeof setup>) => {
    t.mind.goal = "rest";
    t.prompts.length = 0;
    for (let i = 0; i < 3 && !t.prompts.length; i++) await t.w.tick(["gpt-a"]);
    return t.prompts.at(-1)!;
  };

  it("is nothing at all with the setting off", async () => {
    const t = setup("unset");
    expect(JSON.stringify(await ask(t))).not.toMatch(/groupBuildings|build_community_shelter/);
  });

  it("is told to members only, and stays true for a chest from an earlier run", async () => {
    const path = savedFile();
    const t = setup("true", path);
    expect(await ask(t)).toMatchObject({ groupBuildings: true });
    await t.build("build_community_shelter");
    const [chest] = t.chests();
    const after = await ask(t);
    // Not one of its own places, and it can be taken from.
    expect(JSON.stringify(after.ownPlaces ?? [])).not.toContain("chest");
    expect(after.unavailableGoals).not.toContain("withdraw");
    leaveByChoice(t.w.store, "gpt-a");
    expect(await ask(t)).not.toHaveProperty("groupBuildings");
    await worlds.pop()!.close();

    const off = setup("false", path);
    off.w.world.blocks.set(`${chest!.x},${chest!.y},${chest!.z}`, "chest");
    expect(off.usable("gpt-b")).toEqual([key(chest!)]);
    off.w.store.addCommunityMember("north", "gpt-a", audit);
    const later = await ask(off);
    expect(later.groupBuildings).toBe(true);
    expect(later.unavailableGoals).toContain("build_community_shelter");
  }, 180_000);
});

describe("saved runs", () => {
  it("from before this was recorded keep every building and chest personal", async () => {
    const path = savedFile();
    const before = setup("true", path);
    await before.build("build_shelter");
    const [own] = before.chests();
    before.w.store.db.exec(
      "DROP TABLE community_building_projects; DROP TABLE community_building_chests",
    );
    await worlds.pop()!.close();

    const t = setup("true", path);
    expect(t.usable("gpt-a")).toEqual([key(own!)]);
    expect(t.usable("gpt-b")).toEqual([]);
    expect(t.project(false)!.status).toBe("COMPLETED");
    expect(t.project(true)).toBeUndefined();
  }, 180_000);

  it("go on with a building that was half done, and report it apart from the personal ones", async () => {
    const path = savedFile();
    const first = setup("true", path);
    const { blocks, chests, doors } = first.w.world;
    const placed = () => first.w.bodies.get("gpt-a")!.stats.placed.length;
    await first.until(() => first.project(true) !== undefined && placed() >= 6);
    const site = first.project(true)!.site;
    const held = first.w.bodies.get("gpt-a")!.items.map(({ name, count }) => ({ name, count }));
    await worlds.pop()!.close();

    const t = setup("true", path);
    for (const [cell, name] of blocks) t.w.world.blocks.set(cell, name);
    for (const [cell, contents] of chests) t.w.world.chests.set(cell, contents);
    for (const [cell, state] of doors) t.w.world.doors.set(cell, state);
    for (const { name, count } of held) t.give("gpt-a", name, count);
    await t.build("build_community_shelter");
    expect(t.project(true)!.site).toEqual(site);
    expect(t.usable("gpt-b")).toHaveLength(1);

    ensureRunTables(t.w.store);
    t.w.store.db
      .prepare("INSERT INTO run_segments (run_id, started_at, manifest) VALUES ('r', ?, ?)")
      .run(
        "2000-01-01T00:00:00.000Z",
        JSON.stringify({ runId: "r", citizens: [{ id: "gpt-a", name: "A", community: "north" }] }),
      );
    const section = runReport(path).split("## Shelters\n")[1]!.split("\n\n## ")[0]!;
    expect(section).toBe("north: none\nnorth, built for the community: complete (1)");
  }, 240_000);
});
