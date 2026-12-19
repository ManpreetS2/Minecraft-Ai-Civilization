import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "gather authorization regression" };
const target = { x: 6, y: 64, z: 5 };
const base = {
  action: "mineBlock",
  task: "gather_wood",
  goal: "gather_wood",
  source: "planner" as const,
  reason: "gather",
  priority: 1,
};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

function scenario(kind: "oak_log" | "sweet_berry_bush" = "oak_log") {
  const store = new CivilizationStore(":memory:");
  store.upsertCommunity("north", "North", audit);
  store.upsertCommunity("south", "South", audit);
  store.addCommunityMember("north", "citizen_atlas", audit);
  store.addCommunityMember("south", "citizen_theo", audit);
  store.upsertCitizen({
    id: "citizen_theo",
    name: "Theo",
    minecraftUsername: "Theo",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "online",
  });
  const fx = createMineflayerCraftFixture({ start: { x: 5.5, y: 64, z: 5.5 }, trees: [] });
  fx.world.set("6,64,5", kind);
  fx.ctx.citizenId = "citizen_theo";
  Object.assign(fx.ctx.bot, { game: { dimension: "minecraft:overworld" } });
  setNavigationBackend(fx.nav);
  return { store, fx, owner: communityPhysicalState(store).forCitizen("citizen_atlas") };
}

describe("community gather authorization", () => {
  it("applies registered resource access to workstation prerequisites", async () => {
    const { store, fx, owner } = scenario();
    try {
      const key = physicalBlockKey("overworld", target);
      expect(owner.registerAsset("ore", "overworld", target)).toBe(true);
      const craft = { ...base, action: "obtainItem", task: "obtain_item", item: "crafting_table" };
      await executePlan(fx.ctx, craft, store, new EventBus());
      expect(fx.stats.digs).toEqual([]);
      expect(owner.grantAsset(key, "citizen_theo")).toBe(true);
      await executePlan(fx.ctx, craft, store, new EventBus());
      expect(fx.stats.digs).toContain("oak_log");
    } finally {
      store.close();
    }
  });
  it.each(["membership", "grant", "shutdown"] as const)(
    "cancels prerequisite gathering when %s changes",
    async (change) => {
      const { store, fx, owner } = scenario();
      try {
        const key = physicalBlockKey("overworld", target);
        expect(owner.registerAsset("ore", "overworld", target)).toBe(true);
        expect(owner.grantAsset(key, "citizen_theo")).toBe(true);
        const abort = new AbortController();
        fx.ctx.signal = abort.signal;
        let changed = false;
        const navigateToInteractWithBlock: NavigationBackend["navigateToInteractWithBlock"] =
          async (_bot, position) => {
            if (change === "membership")
              changed = store.removeCommunityMember("south", "citizen_theo", audit);
            else if (change === "grant") changed = owner.revokeAsset(key, "citizen_theo");
            else {
              abort.abort();
              changed = true;
            }
            return ok({ position, distance: 1 }, 0);
          };
        setNavigationBackend({ ...fx.nav, navigateToInteractWithBlock });
        const craft = {
          ...base,
          action: "obtainItem",
          task: "obtain_item",
          item: "crafting_table",
        };
        const result = await executePlan(fx.ctx, craft, store, new EventBus());
        expect(changed).toBe(true);
        expect(result.success).toBe(false);
        expect(fx.stats.digs).toEqual([]);
      } finally {
        store.close();
      }
    },
  );
  it("preserves gathering of unclaimed natural wood", async () => {
    const { store, fx } = scenario();
    try {
      const result = await executePlan(fx.ctx, base, store, new EventBus());
      expect(result.success).toBe(true);
      expect(fx.stats.digs).toContain("oak_log");
    } finally {
      store.close();
    }
  });

  it("refuses another community's registered block and allows an explicit grant", async () => {
    const { store, fx, owner } = scenario();
    try {
      const key = physicalBlockKey("overworld", target);
      expect(owner.registerAsset("ore", "overworld", target)).toBe(true);
      const denied = await executePlan(fx.ctx, base, store, new EventBus());
      expect(denied.success).toBe(false);
      if (!denied.success) expect(denied.code).toBe("ACCESS_DENIED");
      expect(fx.stats.digs).toEqual([]);
      expect(owner.grantAsset(key, "citizen_theo")).toBe(true);
      const granted = await executePlan(fx.ctx, base, store, new EventBus());
      expect(granted.success).toBe(true);
      expect(fx.stats.digs).toContain("oak_log");
    } finally {
      store.close();
    }
  });

  it("does not gather berries growing on another community's registered farm", async () => {
    const { store, fx, owner } = scenario("sweet_berry_bush");
    try {
      expect(owner.registerAsset("farm", "overworld", { ...target, y: target.y - 1 })).toBe(true);
      const result = await executePlan(
        fx.ctx,
        { ...base, action: "gatherFood", task: "gather_food", goal: "gather_food" },
        store,
        new EventBus(),
      );
      expect(result.success).toBe(false);
      expect(fx.stats.digs).toEqual([]);
      expect(fx.count("sweet_berries")).toBe(0);
    } finally {
      store.close();
    }
  });

  it.each(["membership", "grant", "shutdown"] as const)(
    "does not dig after %s changes during approach",
    async (change) => {
      const { store, fx, owner } = scenario();
      try {
        const key = physicalBlockKey("overworld", target);
        expect(owner.registerAsset("ore", "overworld", target)).toBe(true);
        expect(owner.grantAsset(key, "citizen_theo")).toBe(true);
        const abort = new AbortController();
        fx.ctx.signal = abort.signal;
        let changed = false;
        const navigateToInteractWithBlock: NavigationBackend["navigateToInteractWithBlock"] =
          async (_bot, position) => {
            if (change === "membership")
              changed = store.removeCommunityMember("south", "citizen_theo", audit);
            else if (change === "grant") changed = owner.revokeAsset(key, "citizen_theo");
            else {
              abort.abort();
              changed = true;
            }
            return ok({ position, distance: 1 }, 0);
          };
        setNavigationBackend({ ...fx.nav, navigateToInteractWithBlock });
        const result = await executePlan(fx.ctx, base, store, new EventBus());
        expect(changed).toBe(true);
        expect(result.success).toBe(false);
        expect(fx.stats.digs).toEqual([]);
      } finally {
        store.close();
      }
    },
  );
  it.each(["membership", "shutdown"] as const)(
    "does not attack a food animal after %s changes during targeting",
    async (change) => {
      const { store, fx } = scenario();
      try {
        fx.world.delete("6,64,5");
        const abort = new AbortController();
        fx.ctx.signal = abort.signal;
        const cow = { id: 1, name: "cow", position: { x: 6, y: 64, z: 5 }, isValid: true };
        const hit = vi.fn();
        Object.assign(fx.ctx.body, {
          nearbyEntities: () => [cow],
          trackEntity: () => undefined,
          clearTrackedEntity: () => undefined,
        });
        Object.assign(fx.ctx.bot, {
          entities: { 1: cow },
          attack: hit,
          lookAt: async () => {
            if (change === "membership")
              store.removeCommunityMember("south", "citizen_theo", audit);
            else abort.abort();
          },
        });
        const result = await executePlan(
          fx.ctx,
          { ...base, action: "gatherFood", task: "gather_food", goal: "gather_food" },
          store,
          new EventBus(),
        );
        expect(result.success).toBe(false);
        if (!result.success) expect(result.code).toBe("CANCELLED");
        expect(hit).not.toHaveBeenCalled();
      } finally {
        store.close();
      }
    },
  );
});
