/** Members really using one group chest: real executor, container code and SQLite over a shared offline world. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, fail, loadConfig, type ActionResult } from "@civ/shared";
import { cellClaimKey } from "./claims.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { leaveByChoice } from "./community-config.js";
import { completionMemoryForTask, executePlan } from "./executor.js";
import { groupChests } from "./own-chest.js";
import type { PlannedTask } from "./planner.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const audit = { actor: "orchestrator-config" as const, reason: "group chest use test" };
const chest = { x: 3, y: 64, z: -3 };
const key = physicalBlockKey("overworld", chest);
const worlds: OfflinePhysicalWorld[] = [];
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

const MEMBERS = ["gpt-a", "gpt-b"] as const;

/** gpt-a and gpt-b are the group, claude-a another one. gpt-a placed the chest for its group. */
function setup() {
  const w = new OfflinePhysicalWorld({
    count: 4,
    config: loadConfig({
      DEMO_PROFILE: "none",
      HUMAN_DIRECTIVES_ENABLED: "false",
      COMMUNITIES_JSON: JSON.stringify([
        { id: "north", memberIds: MEMBERS },
        { id: "south", memberIds: ["claude-a", "claude-b"] },
      ]),
    }),
  });
  worlds.push(w);
  const of = (id: string) => communityPhysicalState(w.store).forCitizen(id);
  const place = (id: string, at: typeof chest) => {
    w.world.blocks.set(`${at.x},${at.y},${at.z}`, "chest");
    expect(of(id).registerAsset("chest", "overworld", at)).toBe(true);
  };
  place("gpt-a", chest);
  expect(of("gpt-a").shareWithGroup(key)).toBe(true);

  const inside = (at = chest) => {
    const id = `${at.x},${at.y},${at.z}`;
    if (!w.world.chests.has(id)) w.world.chests.set(id, {});
    return w.world.chests.get(id)!;
  };
  const held = (id: string, name = "oak_log") =>
    w.bodies.get(id)!.items.reduce((sum, item) => sum + (item.name === name ? item.count : 0), 0);
  const give = (id: string, count: number, name = "oak_log") => {
    const fx = w.bodies.get(id)!;
    const type = (fx.bot.registry.itemsByName as Record<string, { id: number }>)[name]!.id;
    const slots = fx.bot.inventory.slots;
    const stack = { name, type, count, slot: slots.indexOf(null, 9), metadata: null };
    fx.items.push(stack);
    slots[stack.slot] = stack;
  };
  const runtime = new SettlementRuntime();
  const act = (
    id: string,
    action: "depositItems" | "withdrawItems",
    over: Partial<PlannedTask> = {},
  ): Promise<ActionResult> => {
    const ctx = w.bodies.get(id)!.ctx;
    ctx.citizenId = id;
    return executePlan(
      ctx,
      {
        goal: action === "depositItems" ? "deposit" : "withdraw",
        task: action === "depositItems" ? "deposit" : "withdraw",
        action,
        source: "llm",
        reason: "chosen",
        priority: 1,
        item: "oak_log",
        count: 5,
        ...over,
      },
      w.store,
      new EventBus(),
      runtime.forCitizen(id),
    );
  };
  return { w, of, place, inside, held, give, act, runtime };
}
const code = (result: ActionResult) => (result.success ? "ok" : result.code);

describe("using the group's chest", () => {
  it("lets another member put in and take out, and nobody of another group", async () => {
    const t = setup();
    t.give("gpt-b", 8);
    expect(code(await t.act("gpt-b", "depositItems", { count: 8 }))).toBe("ok");
    expect(t.inside()).toEqual({ oak_log: 8 });
    expect(code(await t.act("gpt-b", "withdrawItems"))).toBe("ok");
    expect([t.inside().oak_log, t.held("gpt-b")]).toEqual([3, 5]);

    expect(code(await t.act("claude-a", "withdrawItems", { count: 1 }))).toBe(
      "CONTAINER_NOT_FOUND",
    );
    expect(t.inside()).toEqual({ oak_log: 3 });
  });

  it("refuses a former member", async () => {
    const t = setup();
    t.inside().oak_log = 9;
    t.w.store.removeCommunityMember("north", "gpt-b", audit);
    expect((await t.act("gpt-b", "withdrawItems")).success).toBe(false);
    expect(t.inside()).toEqual({ oak_log: 9 });
  });

  it("checks again at the open chest: nothing moves when the member leaves meanwhile", async () => {
    const t = setup();
    t.inside().oak_log = 9;
    const bot = t.w.bodies.get("gpt-b")!.ctx.bot;
    const open = bot.openContainer.bind(bot);
    const opened = vi.fn(async (...args: Parameters<typeof open>) => {
      const window = await open(...args);
      t.w.store.removeCommunityMember("north", "gpt-b", audit);
      return window;
    });
    Object.assign(bot, { openContainer: opened });
    expect((await t.act("gpt-b", "withdrawItems")).success).toBe(false);
    expect(opened).toHaveBeenCalledOnce();
    expect([t.inside().oak_log, t.held("gpt-b")]).toEqual([9, 0]);
  });

  it("stays open to the members when the one who placed it leaves, and closes to that one", async () => {
    const t = setup();
    t.inside().oak_log = 9;
    leaveByChoice(t.w.store, "gpt-a");
    expect(code(await t.act("gpt-b", "withdrawItems"))).toBe("ok");
    expect([t.inside().oak_log, t.held("gpt-b")]).toEqual([4, 5]);
    t.give("gpt-a", 5);
    expect(code(await t.act("gpt-a", "withdrawItems"))).toBe("CONTAINER_NOT_FOUND");
    expect(code(await t.act("gpt-a", "depositItems"))).toBe("CONTAINER_NOT_FOUND");
    expect(t.inside()).toEqual({ oak_log: 4 });
  });

  it("leaves a personal chest with its owner, who leaves the group, and with nobody else", async () => {
    const t = setup();
    const own = { x: -10, y: 64, z: -6 };
    t.place("gpt-b", own);
    t.inside(own).oak_log = 5;
    for (const joins of [undefined, "south"]) {
      const from = t.w.store.getCommunityDirectory().communityOf("gpt-b");
      if (from) leaveByChoice(t.w.store, "gpt-b");
      if (joins) t.w.store.addCommunityMember(joins, "gpt-b", audit);
      expect(
        t
          .of("gpt-b")
          .usableChests()
          .map((a) => a.position),
      ).toEqual([own]);
      for (const other of ["gpt-a", "claude-a"]) {
        expect((await t.act(other, "withdrawItems")).success).toBe(false);
        expect(t.inside(own)).toEqual({ oak_log: 5 });
      }
    }
    expect(code(await t.act("gpt-b", "withdrawItems"))).toBe("ok");
    expect(t.inside(own).oak_log).toBe(0);
  });

  it("serves one member at a time, with nothing lost or duplicated", async () => {
    const t = setup();
    t.inside().oak_log = 6;
    const both = () => Promise.all(MEMBERS.map((id) => t.act(id, "withdrawItems", { count: 6 })));
    expect((await both()).map(code).sort()).toEqual(["CONTAINER_BUSY", "ok"]);
    expect(t.inside().oak_log! + t.held("gpt-a") + t.held("gpt-b")).toBe(6);

    for (const id of MEMBERS) t.give(id, 4, "cobblestone");
    let rounds = 0;
    while (MEMBERS.some((id) => t.held(id, "cobblestone")) && rounds++ < 4)
      await Promise.all(
        MEMBERS.filter((id) => t.held(id, "cobblestone")).map((id) =>
          t.act(id, "depositItems", { item: "cobblestone", count: 4 }),
        ),
      );
    expect(t.inside().cobblestone).toBe(8);
  });

  it("moves nothing once another member has the chest because this one took too long", async () => {
    const t = setup();
    t.inside().oak_log = 6;
    const bot = t.w.bodies.get("gpt-b")!.ctx.bot;
    const open = bot.openContainer.bind(bot);
    Object.assign(bot, {
      openContainer: async (...args: Parameters<typeof open>) => {
        const window = await open(...args);
        const cell = cellClaimKey(chest.x, chest.y, chest.z);
        expect(t.runtime.claims.ownerOf("container", cell)).toBe("gpt-b");
        t.runtime.claims.releaseOwner("gpt-b");
        t.runtime.claims.tryClaim("container", cell, "gpt-a", 30_000);
        return window;
      },
    });
    expect((await t.act("gpt-b", "withdrawItems")).success).toBe(false);
    expect([t.inside().oak_log, t.held("gpt-b")]).toEqual([6, 0]);
  });

  it("uses a member's own chest before the group's, however much nearer the group's is", async () => {
    const t = setup();
    const own = { x: -10, y: 64, z: -6 };
    t.place("gpt-b", own);
    t.give("gpt-b", 5);
    expect(code(await t.act("gpt-b", "depositItems"))).toBe("ok");
    expect([t.inside(own).oak_log, t.inside().oak_log]).toEqual([5, undefined]);
  });

  describe("putting away while it has a chest of its own", () => {
    const far = { x: 200, y: 64, z: 0 };
    /** gpt-b's own chest, not loaded until gpt-b is within 30 blocks of it. The group's stands in view. */
    function away(at = far, dimension = "overworld") {
      const t = setup();
      if (dimension === "overworld") t.place("gpt-b", at);
      else expect(t.of("gpt-b").registerAsset("chest", dimension, at)).toBe(true);
      const { bot } = t.w.bodies.get("gpt-b")!;
      const blockAt = bot.blockAt.bind(bot);
      bot.blockAt = ((cell: typeof far) =>
        Math.hypot(cell.x - bot.entity.position.x, cell.z - bot.entity.position.z) > 30
          ? null
          : blockAt(cell as never)) as typeof bot.blockAt;
      t.give("gpt-b", 5);
      return t;
    }

    it("goes to its own when only the group's is in sight", async () => {
      const t = away();
      expect(code(await t.act("gpt-b", "depositItems"))).toBe("ok");
      expect([t.inside(far).oak_log, t.inside()]).toEqual([5, {}]);
    });

    it("keeps its things and says why when it cannot get back to its own", async () => {
      const t = away();
      const nav = t.w.bodies.get("gpt-b")!.nav as unknown as Record<string, unknown>;
      for (const walk of ["navigateToPosition", "navigateNear"])
        nav[walk] = async () => fail("PATH_BLOCKED", "no way through", 0, true);
      const result = await t.act("gpt-b", "depositItems");
      expect(result).toMatchObject({ success: false });
      expect((result as { error: string }).error).toMatch(/^Could not get back to my chest/);
      expect([t.held("gpt-b"), t.inside()]).toEqual([5, {}]);
    });

    it("keeps its things when its own is in another dimension", async () => {
      const t = away(far, "the_nether");
      expect(await t.act("gpt-b", "depositItems")).toMatchObject({
        success: false,
        error:
          "Your own chest cannot be used from here, and nothing was put into your group's chest",
      });
      expect([t.held("gpt-b"), t.inside()]).toEqual([5, {}]);
    });

    it("shares nothing on finding its own gone, and uses the group's only when it chooses again", async () => {
      const t = away({ x: -10, y: 64, z: -6 });
      t.w.world.blocks.delete("-10,64,-6");
      expect(await t.act("gpt-b", "depositItems")).toMatchObject({
        success: false,
        error: "Your own chest is no longer there, and nothing was put into your group's chest",
      });
      expect([t.held("gpt-b"), t.inside()]).toEqual([5, {}]);
      expect(code(await t.act("gpt-b", "depositItems"))).toBe("ok");
      expect(t.inside()).toEqual({ oak_log: 5 });
    });
  });

  it("does not share a chest that a member put down for its own things", async () => {
    const t = setup();
    t.w.world.blocks.delete(`${chest.x},${chest.y},${chest.z}`);
    const here = t.w.bodies.get("gpt-b")!.bot.entity.position.floored();
    for (const z of [-1, 1]) t.w.world.blocks.set(`${here.x + 1},64,${here.z + z}`, "oak_planks");
    t.give("gpt-b", 1, "chest");
    t.give("gpt-b", 5);
    expect(await t.act("gpt-b", "depositItems")).toMatchObject({ success: true });
    expect(
      t
        .of("gpt-b")
        .accessibleAssets()
        .map((asset) => asset.kind),
    ).toEqual(["chest"]);
    expect(
      t
        .of("gpt-a")
        .usableChests()
        .map((asset) => asset.key),
    ).toEqual([key]);
  });

  it("takes out of a member's own chest first, and out of the group's when its own has none", async () => {
    const t = setup();
    const own = { x: -10, y: 64, z: -6 };
    t.place("gpt-b", own);
    t.inside(own).oak_log = 5;
    t.inside().oak_log = 9;
    expect(await t.act("gpt-b", "withdrawItems")).toMatchObject({ data: { whose: "own" } });
    expect([t.inside(own).oak_log, t.inside().oak_log]).toEqual([0, 9]);
    const second = await t.act("gpt-b", "withdrawItems");
    expect(second).toMatchObject({ success: true, data: { whose: "group's", count: 5 } });
    expect(completionMemoryForTask("withdraw", second)).toBe(
      "Took 5 oak_log out of your group's chest",
    );
    expect([t.inside().oak_log, t.held("gpt-b")]).toEqual([4, 10]);
  });

  it("lets nobody take out of a member's chest that is not shared", async () => {
    const t = setup();
    const own = { x: -10, y: 64, z: -6 };
    t.place("gpt-b", own);
    t.inside(own).oak_log = 5;
    expect(code(await t.act("gpt-a", "withdrawItems"))).toBe("ITEM_NOT_FOUND");
    expect(t.inside(own)).toEqual({ oak_log: 5 });
  });

  it("does not try a group chest again that it found gone, until it stands there again", async () => {
    const t = setup();
    const { ctx } = t.w.bodies.get("gpt-b")!;
    ctx.citizenId = "gpt-b";
    const cell = `${chest.x},${chest.y},${chest.z}`;
    expect(groupChests(ctx, t.w.store)).toEqual([chest]);
    t.w.world.blocks.delete(cell);
    expect(await t.act("gpt-b", "withdrawItems")).toMatchObject({
      error: "Your group's chest is no longer there",
    });
    expect(groupChests(ctx, t.w.store)).toEqual([]);
    t.w.world.blocks.set(cell, "chest");
    expect(groupChests(ctx, t.w.store)).toEqual([chest]);
  });
});
