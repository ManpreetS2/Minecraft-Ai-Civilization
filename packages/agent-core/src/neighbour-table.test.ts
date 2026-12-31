/** A neighbour's crafting table must not stop a citizen from using, or making, its own. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, fail, loadConfig } from "@civ/shared";
import { communityPhysicalState } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const worlds: OfflinePhysicalWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

const pickaxe: PlannedTask = {
  goal: "craft_tools",
  task: "craft_tools",
  action: "obtainItem",
  item: "wooden_pickaxe",
  source: "planner",
  reason: "tools",
  priority: 1,
};

function setup() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", memberIds: ["gpt-a", "gpt-b"] },
      { id: "south", memberIds: ["claude-a", "claude-b"] },
    ]),
  });
  const w = new OfflinePhysicalWorld({ config, count: 4 });
  worlds.push(w);
  const fx = w.bodies.get("gpt-a")!;
  fx.ctx.citizenId = "gpt-a";
  const slots = fx.bot.inventory.slots as unknown[];
  for (const [index, name, count] of [
    [20, "oak_planks", 12],
    [21, "stick", 4],
  ] as const) {
    const id = fx.bot.registry.itemsByName[name]!.id;
    const stack = { name, type: id, count, slot: index, metadata: null };
    (fx.items as unknown[]).push(stack);
    slots[index] = stack;
  }
  const opened: string[] = [];
  const activate = fx.bot.activateBlock.bind(fx.bot);
  fx.bot.activateBlock = (block: Parameters<typeof activate>[0]) => {
    const p = (block as unknown as { position: { x: number; y: number; z: number } }).position;
    opened.push(`${p.x},${p.y},${p.z}`);
    return activate(block);
  };
  /** A crafting table in the world, owned by `owner`. */
  const table = (owner: string, x: number, z: number) => {
    w.world.blocks.set(`${x},64,${z}`, "crafting_table");
    expect(
      communityPhysicalState(w.store)
        .forCitizen(owner)
        .registerAsset("crafting_table", "overworld", { x, y: 64, z }),
    ).toBe(true);
    return `${x},64,${z}`;
  };
  const tables = () => [...w.world.blocks.values()].filter((n) => n === "crafting_table").length;
  const craft = () => executePlan(fx.ctx, pickaxe, w.store, new EventBus());
  return { w, fx, opened, table, tables, craft };
}

describe("crafting beside a neighbour's table", () => {
  it.each(["gpt-b", "claude-a"])(
    "uses its own table, not %s's nearer one",
    async (owner) => {
      const t = setup();
      const theirs = t.table(owner, 1, 0);
      const mine = t.table("gpt-a", 4, 0);
      const result = await t.craft();
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(t.fx.count("wooden_pickaxe")).toBe(1);
      expect(t.opened).toContain(mine);
      expect(t.opened).not.toContain(theirs);
    },
    30_000,
  );

  it("sets its own down a step lower from the top of a rise", async () => {
    const t = setup();
    const { x, z } = t.fx.bot.entity.position.floored();
    t.w.world.blocks.set(`${x},64,${z}`, "dirt");
    t.fx.bot.entity.position.y = 65;
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.fx.count("wooden_pickaxe")).toBe(1);
    expect(t.tables()).toBe(1);
  }, 30_000);

  it("makes its own beside someone else's and crafts on the first try", async () => {
    const t = setup();
    const theirs = t.table("gpt-b", 1, 0);
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.fx.count("wooden_pickaxe")).toBe(1);
    const assets = communityPhysicalState(t.w.store).forCitizen("gpt-a").accessibleAssets();
    expect(assets.map((asset) => asset.kind)).toEqual(["crafting_table"]);
    expect(t.tables()).toBe(2);
    expect(t.opened).not.toContain(theirs);
    expect(t.w.world.blocks.get(theirs)).toBe("crafting_table");
  }, 30_000);

  it("walks to its own distant table instead of making another", async () => {
    const t = setup();
    const mine = t.table("gpt-a", 60, 0);
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.fx.count("wooden_pickaxe")).toBe(1);
    expect(t.opened).toContain(mine);
    expect(t.tables()).toBe(1);
  }, 30_000);

  it("does not put a table where its own shelter is going", async () => {
    const t = setup();
    communityPhysicalState(t.w.store)
      .forCitizen("gpt-a")
      .saveConstructionProject(
        JSON.stringify({
          blueprintId: "basic_shelter_v1",
          status: "PROCURING",
          facing: "south",
          site: { x: 1, y: 64, z: -1 },
        }),
      );
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.w.world.blocks.get("-1,64,0")).toBe("crafting_table");
  }, 30_000);

  const explicit = (t: ReturnType<typeof setup>, forCrafting?: boolean) =>
    executePlan(
      t.fx.ctx,
      { ...pickaxe, item: "crafting_table", forCrafting },
      t.w.store,
      new EventBus(),
    );
  const tableCrafts = (t: ReturnType<typeof setup>) =>
    t.fx.stats.craftCalls.filter((call) => call.result === "crafting_table").length;

  it("crafts a table when that is what was chosen, though one is in reach", async () => {
    const t = setup();
    t.table("gpt-a", 4, 0);
    const result = await explicit(t);
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(tableCrafts(t)).toBe(1);
    expect(t.fx.count("crafting_table")).toBe(1);
  }, 30_000);

  it("does not take tables nobody has registered for its own", async () => {
    const t = setup();
    const theirs = ["1,64,0", "-1,64,0", "0,64,1", "0,64,-1"];
    for (const cell of theirs) t.w.world.blocks.set(cell, "crafting_table");
    await explicit(t);
    const assets = communityPhysicalState(t.w.store).forCitizen("gpt-a").accessibleAssets();
    for (const cell of theirs) {
      expect(t.w.world.blocks.get(cell)).toBe("crafting_table");
      expect(assets.map((asset) => asset.key).filter((key) => key.endsWith(`,${cell}]`))).toEqual(
        [],
      );
    }
  }, 30_000);

  it("crafts none when a table is only wanted to craft something else", async () => {
    const t = setup();
    t.table("gpt-a", 40, 0);
    const result = await explicit(t, true);
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(tableCrafts(t)).toBe(0);
    expect(t.tables()).toBe(1);
  }, 30_000);

  it("does not walk beyond a day's errand for its old table", async () => {
    const t = setup();
    const mine = t.table("gpt-a", 100, 0);
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.opened).not.toContain(mine);
    expect(t.tables()).toBe(2);
  }, 30_000);

  it("says a thing does not exist before it sets a table down for it", async () => {
    const t = setup();
    const plan = { ...pickaxe, item: "flying_carpet" };
    const result = await executePlan(t.fx.ctx, plan, t.w.store, new EventBus());
    expect(result).toMatchObject({ success: false, code: "UNKNOWN_ITEM", retryable: false });
    expect(t.tables()).toBe(0);
    expect(t.fx.stats.craftCalls).toEqual([]);
  }, 30_000);

  /** A planned shelter with the citizen standing in the middle of it. */
  const standInPlan = (t: ReturnType<typeof setup>) =>
    communityPhysicalState(t.w.store)
      .forCitizen("gpt-a")
      .saveConstructionProject(
        JSON.stringify({
          blueprintId: "basic_shelter_v1",
          status: "PROCURING",
          facing: "south",
          site: { x: -1, y: 64, z: -1 },
        }),
      );

  it("steps out of its planned shelter to set a table down", async () => {
    const t = setup();
    standInPlan(t);
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    const [x, , z] = [...t.w.world.blocks]
      .find(([, name]) => name === "crafting_table")![0]
      .split(",")
      .map(Number) as [number, number, number];
    expect(x >= -1 && x < 3 && z >= -1 && z < 2).toBe(false);
  }, 30_000);

  it("says once that it cannot when it cannot step out", async () => {
    const t = setup();
    standInPlan(t);
    t.fx.nav.navigateToPosition = () => Promise.resolve(fail("PATH_BLOCKED", "walled in", 1, true));
    const result = await t.craft();
    expect(result.success).toBe(false);
    expect(!result.success && result.retryable).toBe(false);
    expect(!result.success && result.error).toMatch(/step out/);
    expect(t.tables()).toBe(0);
  }, 30_000);

  it("makes another when its own cannot be walked to", async () => {
    const t = setup();
    t.table("gpt-a", 60, 0);
    const walk = t.fx.nav.navigateToInteractWithBlock;
    t.fx.nav.navigateToInteractWithBlock = (bot, block, opts) =>
      block.x === 60
        ? Promise.resolve(fail("PATH_BLOCKED", "no path", 1, true))
        : walk(bot, block, opts);
    const result = await t.craft();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(t.fx.count("wooden_pickaxe")).toBe(1);
    expect(t.tables()).toBe(2);
  }, 30_000);
});
