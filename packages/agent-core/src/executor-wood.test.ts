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
import { executePlan, finalizeWoodGather } from "./executor.js";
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
    entities: {},
    registry: { blocksByName: { oak_log: { id: 17 } } },
    inventory: { items: () => inventory },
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
      unreachable: { has: () => false, mark: () => undefined },
    },
  } as unknown as SkillContext;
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
