import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, fail, ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import type { SkillContext } from "@civ/skills";
import {
  completionMemoryForTask,
  executePlan,
  finalizeWoodGather,
  shouldSearchForAnotherTree,
} from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";

type InvItem = { name: string; count: number };

function inReachNav(): NavigationBackend {
  const done = (target: { x: number; y: number; z: number }) =>
    Promise.resolve(ok({ position: { x: target.x, y: target.y, z: target.z }, distance: 1 }, 1));
  return {
    name: "test-nav",
    navigateToPosition: (_bot, target) => done(target),
    navigateNear: (_bot, target) => done(target),
    navigateToInteractWithBlock: (_bot, block) => done(block),
    navigateToPlaceBlock: (_bot, target) => done(target),
    followEntity: async () => ok({ username: "x", position: { x: 5.5, y: 64, z: 5.5 } }, 1),
    escapeFrom: async (_bot, from) => ok({ position: from, distance: 1 }, 1),
    probeReachability: () => ({ reachable: true, cost: 1 }),
    stop: () => undefined,
  };
}

/**
 * A bot with one oak log in the world. Digging removes the log; `gainOnDig` decides whether
 * the excavated log also lands in the inventory (the case the issue says must not succeed silently).
 */
function woodCtx(inventory: InvItem[], gainOnDig: boolean): SkillContext {
  const logPos = { x: 6, y: 64, z: 5 };
  let logPresent = true;
  const bot = {
    entity: { position: { x: 5.5, y: 64, z: 5.5 }, eyeHeight: 1.62 },
    heldItem: { name: "wooden_axe", count: 1 },
    entities: {},
    registry: { blocksByName: { oak_log: { id: 17 } } },
    tool: {
      async equipForBlock() {
        return undefined;
      },
    },
    inventory: {
      items: () => inventory,
      get slots() {
        return inventorySlots(inventory);
      },
      inventoryStart: 9,
      inventoryEnd: 44,
    },
    findBlocks() {
      return logPresent ? [logPos] : [];
    },
    blockAt(pos: { x: number; y: number; z: number }) {
      const isLog =
        logPresent &&
        Math.floor(pos.x) === logPos.x &&
        Math.floor(pos.y) === logPos.y &&
        Math.floor(pos.z) === logPos.z;
      return {
        name: isLog ? "oak_log" : "air",
        position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      };
    },
    async lookAt() {
      return undefined;
    },
    async dig() {
      logPresent = false;
      if (gainOnDig) inventory.push({ name: "oak_log", count: 1 });
    },
  };
  return {
    citizenId: "citizen_atlas",
    bot: bot as unknown as SkillContext["bot"],
    timeoutMs: 2_000,
    body: {
      position: () => ({ x: 5.5, y: 64, z: 5.5 }),
      nearbyEntities: () => [],
      nearbyPlayers: () => [],
      unreachable: { has: () => false, mark: () => undefined, markEscalating: () => 25_000 },
    },
  } as unknown as SkillContext;
}

function inventorySlots(inventory: InvItem[]): Array<InvItem | null> {
  const slots: Array<InvItem | null> = Array.from({ length: 46 }, () => null);
  inventory.forEach((item, index) => {
    slots[9 + index] = item;
  });
  return slots;
}

/**
 * Two-log world for the #92 cases. `dropOnDig` leaves the cut log as a dropped item entity a few
 * blocks away instead of putting it straight into inventory; walking to it (navigateNear in the
 * test backend) collects it. `unreachable` logs fail navigation with eye-reach VERIFY_FAILED.
 */
function woodWorldCtx(opts: {
  logs: Array<{ x: number; y: number; z: number }>;
  inventory: InvItem[];
  dropOnDig?: boolean;
  unreachable?: Array<{ x: number; y: number; z: number }>;
}): { ctx: SkillContext; dug: string[]; bot: Record<string, unknown> } {
  const origin = { x: 5.5, y: 64, z: 5.5 };
  const at = (p: { x: number; y: number; z: number }) => ({
    ...p,
    distanceTo: (o: { x: number; y: number; z: number }) =>
      Math.hypot(o.x - p.x, o.y - p.y, o.z - p.z),
  });
  const remaining = opts.logs.map((p) => ({ ...p }));
  const dug: string[] = [];
  const bot: Record<string, unknown> = {
    entity: { position: at(origin), eyeHeight: 1.62 },
    heldItem: { name: "wooden_axe", count: 1 },
    entities: {} as Record<string, unknown>,
    registry: { blocksByName: { oak_log: { id: 17 } } },
    tool: {
      async equipForBlock() {
        return undefined;
      },
    },
    inventory: {
      items: () => opts.inventory,
      get slots() {
        return inventorySlots(opts.inventory);
      },
      inventoryStart: 9,
      inventoryEnd: 44,
    },
    findBlocks() {
      return remaining.map((p) => ({ ...p }));
    },
    blockAt(pos: { x: number; y: number; z: number }) {
      const hit = remaining.find(
        (p) => p.x === Math.floor(pos.x) && p.y === Math.floor(pos.y) && p.z === Math.floor(pos.z),
      );
      return {
        name: hit ? "oak_log" : "air",
        position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      };
    },
    async lookAt() {
      return undefined;
    },
    async dig(block: { position: { x: number; y: number; z: number } }) {
      const cut = remaining.find(
        (p) => p.x === block.position.x && p.y === block.position.y && p.z === block.position.z,
      );
      if (!cut) return;
      remaining.splice(remaining.indexOf(cut), 1);
      dug.push(`${cut.x},${cut.y},${cut.z}`);
      if (opts.dropOnDig) {
        (bot.entities as Record<string, unknown>)["drop"] = {
          name: "item",
          position: at({ x: cut.x + 0.5, y: cut.y, z: cut.z + 2.5 }),
        };
      } else {
        opts.inventory.push({ name: "oak_log", count: 1 });
      }
    },
  };
  const ctx = {
    citizenId: "citizen_atlas",
    bot: bot as unknown as SkillContext["bot"],
    timeoutMs: 2_000,
    body: {
      position: () => origin,
      nearbyEntities: () => [],
      nearbyPlayers: () => [],
      unreachable: { has: () => false, mark: () => undefined, markEscalating: () => 25_000 },
    },
  } as unknown as SkillContext;
  return { ctx, dug, bot };
}

/** Navigation that refuses eye-reach for the given logs and walks to a drop by collecting it. */
function woodNav(opts: {
  bot: Record<string, unknown>;
  inventory: InvItem[];
  unreachable?: Array<{ x: number; y: number; z: number }>;
}): NavigationBackend {
  const base = inReachNav();
  const isUnreachable = (block: { x: number; y: number; z: number }) =>
    (opts.unreachable ?? []).some((p) => p.x === block.x && p.y === block.y && p.z === block.z);
  return {
    ...base,
    navigateToInteractWithBlock: async (_bot, block) =>
      isUnreachable(block)
        ? fail("VERIFY_FAILED", "eye-reach is not enough", 1, true)
        : ok({ position: block, distance: 1 }, 1),
    navigateNear: async (_bot, target) => {
      const entities = opts.bot.entities as Record<string, unknown>;
      if (entities["drop"]) {
        delete entities["drop"];
        opts.inventory.push({ name: "oak_log", count: 1 });
      }
      return ok({ position: target, distance: 1 }, 1);
    },
  };
}

const gatherWoodPlan: PlannedTask = {
  goal: "gather_wood",
  task: "gather_wood",
  action: "mineBlock",
  source: "planner",
  reason: "need wood",
  priority: 0.7,
};

describe("gather_wood succeeds only on verified log gain", () => {
  afterEach(() => {
    setNavigationBackend(createNavigationBackend("pathfinder"));
  });

  it("fails RESOURCE_NOT_ACQUIRED (retryable) when the log is excavated but inventory does not grow", async () => {
    setNavigationBackend(inReachNav());
    const dir = mkdtempSync(join(tmpdir(), "civ-wood-"));
    const store = new CivilizationStore(join(dir, "wood.sqlite"));
    const events = new EventBus();
    const inventory: InvItem[] = [];

    const result = await executePlan(woodCtx(inventory, false), gatherWoodPlan, store, events);

    expect(result.success).toBe(false);
    if (result.success) throw new Error("excavation without inventory gain must not succeed");
    expect(result.code).toBe("RESOURCE_NOT_ACQUIRED");
    expect(result.retryable).toBe(true);
    const failed = events.getRecent().find((e) => e.type === "ActionFailed");
    expect(failed?.payload.code).toBe("RESOURCE_NOT_ACQUIRED");
    expect(events.getRecent().some((e) => e.type === "ActionCompleted")).toBe(false);
    store.close();
  });

  it("succeeds when the excavated log is gained in inventory", async () => {
    setNavigationBackend(inReachNav());
    const dir = mkdtempSync(join(tmpdir(), "civ-wood-"));
    const store = new CivilizationStore(join(dir, "wood.sqlite"));
    const events = new EventBus();
    const inventory: InvItem[] = [];

    const result = await executePlan(woodCtx(inventory, true), gatherWoodPlan, store, events);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.data).toMatchObject({ resourceAcquired: true, logsGained: 1 });
    expect(events.getRecent().some((e) => e.type === "ActionCompleted")).toBe(true);
    store.close();
  });

  it("does not call tools crafted when only a log towards them was gathered", async () => {
    setNavigationBackend(inReachNav());
    const store = new CivilizationStore(":memory:");
    const plan: PlannedTask = {
      ...gatherWoodPlan,
      goal: "craft_tools",
      task: "craft_tools",
      action: "craftItem",
    };
    const result = await executePlan(woodCtx([], true), plan, store, new EventBus());
    store.close();
    expect(result).toMatchObject({ success: true, data: { logsGained: 1, unfinished: true } });
    expect(completionMemoryForTask("craft_tools", result)).toBeUndefined();
  });

  it("picks up a log whose drop lands a short walk away (drop pickup, #87 rule)", async () => {
    const inventory: InvItem[] = [];
    const { ctx, bot } = woodWorldCtx({
      logs: [{ x: 6, y: 64, z: 5 }],
      inventory,
      dropOnDig: true,
    });
    setNavigationBackend(woodNav({ bot, inventory }));
    const dir = mkdtempSync(join(tmpdir(), "civ-wood-"));
    const store = new CivilizationStore(join(dir, "wood-drop.sqlite"));
    const events = new EventBus();

    const result = await executePlan(ctx, gatherWoodPlan, store, events);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.data).toMatchObject({ resourceAcquired: true, logsGained: 1 });
    expect(inventory).toEqual([{ name: "oak_log", count: 1 }]);
    store.close();
  });

  it("skips an eye-reach log for a reachable one (unreachable skip, #89 rule)", async () => {
    const inventory: InvItem[] = [];
    const unreachable = [{ x: 6, y: 64, z: 5 }];
    const { ctx, bot, dug } = woodWorldCtx({
      logs: [
        { x: 6, y: 64, z: 5 },
        { x: 5, y: 64, z: 9 },
      ],
      inventory,
      unreachable,
    });
    setNavigationBackend(woodNav({ bot, inventory, unreachable }));
    const dir = mkdtempSync(join(tmpdir(), "civ-wood-"));
    const store = new CivilizationStore(join(dir, "wood-skip.sqlite"));
    const events = new EventBus();

    const result = await executePlan(ctx, gatherWoodPlan, store, events);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(dug).toEqual(["5,64,9"]);
    expect(inventory).toEqual([{ name: "oak_log", count: 1 }]);
    store.close();
  });
});

describe("finalizeWoodGather", () => {
  it("does not credit an unchanged log count", () => {
    const inventory: InvItem[] = [{ name: "oak_log", count: 3 }];
    const result = finalizeWoodGather(
      woodCtx(inventory, false),
      3,
      ok({ excavated: true, resourceAcquired: false }, 5),
    );
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unchanged log count must fail");
    expect(result.code).toBe("RESOURCE_NOT_ACQUIRED");
    expect(result.retryable).toBe(true);
  });

  it("credits only the positive log delta", () => {
    const inventory: InvItem[] = [{ name: "birch_log", count: 2 }];
    const result = finalizeWoodGather(
      woodCtx(inventory, false),
      0,
      ok({ excavated: true, resourceAcquired: false }, 5),
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.data).toMatchObject({ resourceAcquired: true, logsGained: 2 });
  });

  it("passes through a failed excavation unchanged", () => {
    const attempt = fail("BLOCK_NOT_FOUND", "no logs", 4, true);
    expect(finalizeWoodGather(woodCtx([], false), 0, attempt)).toBe(attempt);
  });
});

describe("gatherWood: look for another tree", () => {
  it("searches for a new tree when logs in range are unreachable or too high, not on other failures", () => {
    for (const code of ["BLOCK_NOT_FOUND", "VERIFY_FAILED", "TARGET_UNREACHABLE", "PATH_BLOCKED"]) {
      expect(shouldSearchForAnotherTree(code)).toBe(true);
    }
    for (const code of ["DEAD", "HOSTILE_NEARBY", "INTERRUPTED", "ACCESS_DENIED", undefined]) {
      expect(shouldSearchForAnotherTree(code)).toBe(false);
    }
  });
});
