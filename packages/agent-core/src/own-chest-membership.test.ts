/** A citizen's own chest when it leaves or joins a group: real executor, container code and SQLite. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, loadConfig, type ActionResult } from "@civ/shared";
import { communityPhysicalState } from "./community-physical-state.js";
import { leaveByChoice } from "./community-config.js";
import { executePlan } from "./executor.js";
import { claimHome } from "./homes.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const audit = { actor: "orchestrator-config" as const, reason: "own chest membership test" };
const chest = { x: 3, y: 64, z: -3 };
const worlds: OfflinePhysicalWorld[] = [];
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

/** gpt-a and gpt-b are one group, claude-a and claude-b another. */
function setup() {
  const w = new OfflinePhysicalWorld({
    count: 4,
    config: loadConfig({
      DEMO_PROFILE: "none",
      HUMAN_DIRECTIVES_ENABLED: "false",
      COMMUNITIES_JSON: JSON.stringify([
        { id: "north", memberIds: ["gpt-a", "gpt-b"] },
        { id: "south", memberIds: ["claude-a", "claude-b"] },
      ]),
    }),
  });
  worlds.push(w);
  const of = (id: string) => communityPhysicalState(w.store).forCitizen(id);
  const cell = `${chest.x},${chest.y},${chest.z}`;
  const place = (id: string, logs = 9) => {
    w.world.blocks.set(cell, "chest");
    w.world.chests.set(cell, { oak_log: logs });
    expect(of(id).registerAsset("chest", "overworld", chest)).toBe(true);
  };
  const inside = () => w.world.chests.get(cell)!.oak_log;
  const give = (id: string, count: number) => {
    const fx = w.bodies.get(id)!;
    const type = (fx.bot.registry.itemsByName as Record<string, { id: number }>).oak_log!.id;
    const slots = fx.bot.inventory.slots;
    const stack = { name: "oak_log", type, count, slot: slots.indexOf(null, 9), metadata: null };
    fx.items.push(stack);
    slots[stack.slot] = stack;
  };
  const runtime = new SettlementRuntime();
  const act = async (id: string, goal: "deposit" | "withdraw", count: number): Promise<string> => {
    const ctx = w.bodies.get(id)!.ctx;
    ctx.citizenId = id;
    const result: ActionResult = await executePlan(
      ctx,
      {
        goal,
        task: goal,
        action: goal === "deposit" ? "depositItems" : "withdrawItems",
        source: "llm",
        reason: "chosen",
        priority: 1,
        item: "oak_log",
        count,
      },
      w.store,
      new EventBus(),
      runtime.forCitizen(id),
    );
    return result.success ? "ok" : result.code;
  };
  const positions = (id: string) =>
    of(id)
      .accessibleAssets()
      .map((asset) => asset.position);
  const join = (community: string, id: string) => w.store.addCommunityMember(community, id, audit);
  return { w, of, place, inside, give, act, positions, join };
}

describe("a citizen's own chest", () => {
  it.each([
    ["leaving its group", undefined],
    ["joining another group", "south"],
  ])("stays in its use after %s, and closed to everyone else", async (_name, joins) => {
    const t = setup();
    t.place("gpt-b");
    leaveByChoice(t.w.store, "gpt-b");
    if (joins) t.join(joins, "gpt-b");
    expect(t.positions("gpt-b")).toEqual([chest]);
    expect(await t.act("gpt-b", "withdraw", 5)).toBe("ok");
    expect(t.inside()).toBe(4);
    expect(await t.act("gpt-b", "deposit", 5)).toBe("ok");
    expect(t.inside()).toBe(9);

    // Neither the former teammate nor a member of the other group.
    for (const other of ["gpt-a", "claude-a"]) {
      expect(t.positions(other)).toEqual([]);
      t.give(other, 2);
      expect(await t.act(other, "withdraw", 1)).toBe("CONTAINER_NOT_FOUND");
      expect(await t.act(other, "deposit", 2)).toBe("CONTAINER_NOT_FOUND");
      expect(t.inside()).toBe(9);
    }
  });

  it("placed while in no group stays in its use when it joins one", async () => {
    const t = setup();
    leaveByChoice(t.w.store, "gpt-b");
    t.place("gpt-b");
    t.join("south", "gpt-b");
    expect(await t.act("gpt-b", "withdraw", 5)).toBe("ok");
    expect(t.inside()).toBe(4);
    expect(await t.act("claude-a", "withdraw", 1)).toBe("CONTAINER_NOT_FOUND");
  });

  it("is the only thing it placed that it keeps", () => {
    const t = setup();
    t.place("gpt-b");
    for (const [i, kind] of (["crafting_table", "furnace", "bed"] as const).entries())
      t.of("gpt-b").registerAsset(kind, "overworld", { x: 20 + i, y: 64, z: 0 });
    expect(t.positions("gpt-b")).toHaveLength(4);
    leaveByChoice(t.w.store, "gpt-b");
    expect(t.positions("gpt-b")).toEqual([chest]);
  });

  it.each(["personalChest", "householdChest"] as const)(
    "stays behind once it is the %s of a home it claimed",
    async (role) => {
      const t = setup();
      t.place("gpt-b");
      const bed = { x: 40, y: 64, z: 40 };
      const claimed = claimHome(t.w.store, {
        citizenId: "gpt-b",
        dimension: "overworld",
        bed,
        origin: bed,
        [role]: chest,
      });
      expect(claimed.success, JSON.stringify(claimed)).toBe(true);
      expect(t.positions("gpt-b")).toEqual([chest]);
      leaveByChoice(t.w.store, "gpt-b");
      expect(t.positions("gpt-b")).toEqual([]);
      expect(await t.act("gpt-b", "withdraw", 1)).toBe("CONTAINER_NOT_FOUND");
      expect(t.inside()).toBe(9);
    },
  );

  it("comes with no home while in no group, as the citizen is told", async () => {
    const t = setup();
    leaveByChoice(t.w.store, "gpt-b");
    const { ctx } = t.w.bodies.get("gpt-b")!;
    ctx.citizenId = "gpt-b";
    const result = await executePlan(
      ctx,
      {
        goal: "rest",
        task: "claim_home",
        action: "claimHome",
        source: "planner",
        reason: "test",
        priority: 1,
      },
      t.w.store,
      new EventBus(),
    );
    expect(result).toMatchObject({
      success: false,
      error: "Home claims require authenticated community membership",
    });
  });
});
