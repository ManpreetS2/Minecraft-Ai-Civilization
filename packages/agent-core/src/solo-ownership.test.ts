/** A run without communities that asked for private ownership: a citizen can reuse what it placed, and nothing else. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, loadConfig } from "@civ/shared";
import { communityPhysicalState } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { assertMayUseChest } from "./property-safety.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";
import { knownChest, knownCraftingTable } from "./workstations.js";

const worlds: OfflinePhysicalWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

type Cell = { x: number; y: number; z: number };

/** gpt-a acts; claude-a only owns things, to stand for somebody else. */
function setup() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: "0",
    SIM_PRIVATE_OWNERSHIP: "true",
  });
  const w = new OfflinePhysicalWorld({ config });
  worlds.push(w);
  w.manager["cognitionFor"] = () => ({
    name: "always-build",
    decide: async () => ({ goal: "build_shelter", priority: 1, reason: "I want a shelter" }),
  });
  const fx = w.bodies.get("gpt-a")!;
  fx.bot.food = 20;
  fx.ctx.citizenId = "gpt-a";
  const slots = fx.bot.inventory.slots as unknown[];
  const give = (slot: number, name: string, count: number) => {
    const type = fx.bot.registry.itemsByName[name]!.id;
    const stack = { name, type, count, slot, metadata: null };
    (fx.items as unknown[]).push(stack);
    slots[slot] = stack;
  };
  const things = (id: string) => communityPhysicalState(w.store).forCitizen(id);
  const run = (plan: Partial<PlannedTask>) =>
    executePlan(
      fx.ctx,
      {
        goal: "deposit",
        task: "t",
        action: "a",
        source: "planner",
        reason: "r",
        priority: 1,
        ...plan,
      },
      w.store,
      new EventBus(),
    );
  const stand = (name: string, at: Cell, owner?: string) => {
    w.world.blocks.set(`${at.x},${at.y},${at.z}`, name);
    if (owner) things(owner).registerAsset(name as "chest", "overworld", at);
  };
  return { w, fx, give, things, run, stand };
}

const deposit = { task: "deposit", action: "depositItems" };
const pickaxe = {
  goal: "craft_tools",
  task: "craft_tools",
  action: "obtainItem",
  item: "wooden_pickaxe",
};

describe("private ownership without communities", () => {
  it("lets a citizen build a shelter, store in its chest and take it out again", async () => {
    const { w, fx, give, things, run } = setup();
    for (let i = 0; i < 24; i++)
      for (let h = 0; h < 2; h++)
        w.world.blocks.set(`${(i % 8) - 4},${64 + h},${-12 - Math.floor(i / 8) * 3}`, "oak_log");
    const status = () => {
      const saved = things("gpt-a").loadConstructionProject();
      return saved ? (JSON.parse(saved) as { status: string }).status : undefined;
    };
    for (let t = 0; t < 240 && status() !== "COMPLETED"; t++) await w.tick(["gpt-a"]);
    expect(status()).toBe("COMPLETED");
    expect(w.store.getSettlement().shelterComplete).toBe(false);

    const chest = fx.stats.placed.find((p) => p.name === "chest")!.position;
    expect(knownChest(fx.ctx, w.store)).toEqual(chest);
    expect(knownCraftingTable(fx.ctx, w.store)).toBeDefined();
    give(30, "cobblestone", 5);
    expect(await run(deposit)).toMatchObject({ success: true });
    expect(fx.count("cobblestone")).toBe(0);
    expect(
      await run({ task: "withdraw", action: "withdrawItems", item: "cobblestone", count: 5 }),
    ).toMatchObject({ success: true });
    expect(fx.count("cobblestone")).toBe(5);

    expect(things("claude-a").accessibleAssets()).toEqual([]);
    expect(assertMayUseChest(w.store, "claude-a", chest, "communal", "overworld").success).toBe(
      false,
    );
  }, 120_000);

  it.each([
    ["another citizen's", "claude-a"],
    ["nobody's", undefined],
  ])("does not open %s chest, and says so without naming a group", async (_whose, owner) => {
    const { fx, give, run, stand } = setup();
    stand("chest", { x: 2, y: 64, z: 0 }, owner);
    give(20, "cobblestone", 5);
    const stored = await run(deposit);
    expect(stored).toMatchObject({ success: false, code: "CONTAINER_NOT_FOUND" });
    expect(JSON.stringify(stored)).not.toMatch(/communit|member|settlement/i);
    const taken = await run({
      task: "withdraw",
      action: "withdrawItems",
      item: "cobblestone",
      count: 1,
    });
    expect(taken).toMatchObject({ success: false, code: "CONTAINER_NOT_FOUND" });
    expect(fx.count("cobblestone")).toBe(5);
  });

  it("crafts at a table of its own, not at another citizen's nearer one", async () => {
    const { w, fx, give, things, run, stand } = setup();
    const theirs = { x: 1, y: 64, z: 0 };
    stand("crafting_table", theirs, "claude-a");
    give(20, "oak_planks", 12);
    give(21, "stick", 4);
    expect(await run(pickaxe)).toMatchObject({ success: true });
    const mine = things("gpt-a").accessibleAssets();
    expect(mine.map((asset) => asset.kind)).toEqual(["crafting_table"]);
    expect(mine[0]!.position).not.toEqual(theirs);
    expect(knownCraftingTable(fx.ctx, w.store)).toEqual(mine[0]!.position);
    expect(things("claude-a").accessibleAssets()).toHaveLength(1);
  }, 30_000);
});
