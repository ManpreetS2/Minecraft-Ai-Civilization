/** Executor authorization bridge tests; transfer results are simulated, not physical proof. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import { depositItems, withdrawItems, type SkillContext } from "@civ/skills";
import { CivilizationStore } from "./store.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";
import { claimScopedHome } from "./scoped-home.js";
import { WORLD_LAB_CLAIMABLE_HOMES } from "./available-homes.js";
import { assertMayUseChest } from "./property-safety.js";
import { claimHome } from "./homes.js";

vi.mock("@civ/skills", async (original) => ({
  ...(await original<typeof import("@civ/skills")>()),
  depositItems: vi.fn(),
  withdrawItems: vi.fn(),
}));
const pos = { x: 12, y: 64, z: 8 };
const audit = { actor: "orchestrator-config" as const, reason: "executor storage regression" };
let store: CivilizationStore;
beforeEach(() => {
  store = new CivilizationStore(":memory:");
  store.upsertCommunity("north", "North", audit);
  store.upsertCommunity("south", "South", audit);
  store.addCommunityMember("north", "citizen_atlas", audit);
  store.addCommunityMember("south", "citizen_theo", audit);
  communityPhysicalState(store)
    .forCitizen("citizen_atlas")
    .registerAsset("chest", "overworld", pos);
  vi.mocked(depositItems).mockReset();
  vi.mocked(withdrawItems).mockReset();
  vi.mocked(withdrawItems).mockResolvedValue(
    ok({ item: "oak_log", count: 1, contents: { oak_log: 2 } }, 1),
  );
  vi.mocked(depositItems).mockResolvedValue(
    ok({ deposited: 3, contents: { oak_log: 3 }, position: pos }, 1),
  );
});
afterEach(() => store.close());
async function ctx(id: string, dimension?: string): Promise<SkillContext> {
  const fx = await loadCraftFixture({ trees: [] });
  fx.ctx.citizenId = id;
  Object.assign(fx.ctx.bot, { game: { dimension }, blockAt: () => ({ name: "chest" }) });
  fx.items.push({ name: "oak_log", count: 3 });
  return fx.ctx;
}
const plan = {
  action: "depositItems",
  task: "deposit",
  goal: "storage",
  source: "planner" as const,
  reason: "test",
  priority: 1,
};

describe("executor scoped communal storage bridge", () => {
  it("uses only the citizen's currently bound personal home chest", async () => {
    const home = WORLD_LAB_CLAIMABLE_HOMES[0]!;
    expect(claimScopedHome(store, "citizen_atlas", "overworld", home.id, home.origin).success).toBe(
      true,
    );
    vi.mocked(depositItems).mockResolvedValue(
      ok({ deposited: 3, contents: { oak_log: 3 }, position: home.personalChest }, 1),
    );
    const own = await ctx("citizen_atlas", "overworld");
    expect(
      (
        await executePlan(
          own,
          { ...plan, task: "deposit_personal", item: "oak_log" },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(true);
    expect(vi.mocked(depositItems).mock.calls[0]?.[2]).toEqual(home.personalChest);
    expect(
      (
        await executePlan(
          own,
          {
            ...plan,
            action: "withdrawItems",
            task: "withdraw_personal",
            item: "oak_log",
            count: 1,
          },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(true);
    expect(vi.mocked(withdrawItems).mock.calls[0]?.[3]).toEqual(home.personalChest);
    expect(
      (
        await executePlan(
          await ctx("citizen_theo", "overworld"),
          { ...plan, task: "deposit_personal" },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(false);
    expect(
      assertMayUseChest(store, "citizen_atlas", home.personalChest, "personal", "the_nether")
        .success,
    ).toBe(false);
    store.removeCommunityMember("north", "citizen_atlas", audit);
    store.addCommunityMember("south", "citizen_atlas", audit);
    expect(
      assertMayUseChest(store, "citizen_atlas", home.personalChest, "personal", "overworld")
        .success,
    ).toBe(false);
    expect(
      (await executePlan(own, { ...plan, task: "deposit_personal" }, store, new EventBus()))
        .success,
    ).toBe(false);
    expect(depositItems).toHaveBeenCalledOnce();
  });

  it("requires both a bound household and explicit chest authorization", async () => {
    const home = WORLD_LAB_CLAIMABLE_HOMES[0]!;
    const shared = { x: home.origin.x + 4, y: home.origin.y, z: home.origin.z };
    expect(claimScopedHome(store, "citizen_atlas", "overworld", home.id, home.origin).success).toBe(
      true,
    );
    expect(
      claimHome(store, {
        citizenId: "citizen_atlas",
        homeId: home.id,
        origin: home.origin,
        entrance: home.entrance,
        bed: home.bed,
        personalChest: home.personalChest,
        householdChest: shared,
        storageAccess: "personal",
      }).success,
    ).toBe(true);
    expect(
      assertMayUseChest(store, "citizen_atlas", shared, "household", "overworld").success,
    ).toBe(false);
    const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
    expect(owner.registerAsset("chest", "overworld", shared)).toBe(true);
    vi.mocked(depositItems).mockResolvedValue(
      ok({ deposited: 3, contents: { oak_log: 3 }, position: shared }, 1),
    );
    expect(
      (
        await executePlan(
          await ctx("citizen_atlas", "overworld"),
          { ...plan, task: "deposit_household", item: "oak_log" },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(true);
    expect(vi.mocked(depositItems).mock.calls[0]?.[2]).toEqual(shared);
    expect(
      (
        await executePlan(
          await ctx("citizen_atlas", "overworld"),
          {
            ...plan,
            action: "withdrawItems",
            task: "withdraw_household",
            item: "oak_log",
            count: 1,
          },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(true);
    expect(vi.mocked(withdrawItems).mock.calls[0]?.[3]).toEqual(shared);
    expect(owner.grantAsset(physicalBlockKey("overworld", shared), "citizen_theo")).toBe(true);
    expect(
      (
        await executePlan(
          await ctx("citizen_theo", "overworld"),
          { ...plan, task: "deposit_household" },
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(false);
  });
  it("allows an authorized withdrawal without publishing community inventory globally", async () => {
    const before = store.getSettlement();
    const withdrawal = { ...plan, action: "withdrawItems", item: "oak_log", count: 1 };
    expect(
      (
        await executePlan(
          await ctx("citizen_atlas", "overworld"),
          withdrawal,
          store,
          new EventBus(),
        )
      ).success,
    ).toBe(true);
    expect(withdrawItems).toHaveBeenCalledOnce();
    expect(store.getSettlement()).toEqual(before);
    expect(
      (await executePlan(await ctx("citizen_theo", "overworld"), withdrawal, store, new EventBus()))
        .success,
    ).toBe(false);
    expect(withdrawItems).toHaveBeenCalledOnce();
  });
  it("passes authenticated dimension and preserves legacy and communal inventory after an authorized transfer", async () => {
    const before = store.getSettlement();
    const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
    const result = await executePlan(
      await ctx("citizen_atlas", "minecraft:overworld"),
      plan,
      store,
      new EventBus(),
    );
    expect(result.success).toBe(true);
    expect(depositItems).toHaveBeenCalledOnce();
    expect(vi.mocked(depositItems).mock.calls[0]?.[2]).toEqual(pos);
    expect(store.getSettlement()).toEqual(before);
    expect(physical.read().state.storageContents).toEqual({});
  });
  it("allows an explicit grant without publishing the owner's metadata or contents globally", async () => {
    const owner = communityPhysicalState(store).forCitizen("citizen_atlas");
    owner.grantAsset(physicalBlockKey("overworld", pos), "citizen_theo");
    const before = store.getSettlement();
    expect(
      (await executePlan(await ctx("citizen_theo", "overworld"), plan, store, new EventBus()))
        .success,
    ).toBe(true);
    expect(depositItems).toHaveBeenCalledOnce();
    expect(store.getSettlement()).toEqual(before);
  });
  it.each([undefined, "the_nether"])(
    "does not use the owned chest in an unbound or different dimension: %s",
    async (dimension) => {
      // No chest item: no placement fallback; the transfer itself must remain uncalled.
      const actor = await ctx("citizen_atlas", dimension);
      const result = await executePlan(actor, plan, store, new EventBus());
      expect(result.success).toBe(false);
      expect(depositItems).not.toHaveBeenCalled();
    },
  );
  it("does not use a rival's ungranted chest", async () => {
    expect(
      (await executePlan(await ctx("citizen_theo", "overworld"), plan, store, new EventBus()))
        .success,
    ).toBe(false);
    expect(depositItems).not.toHaveBeenCalled();
  });
  it("holds a shared chest claim until the transfer finishes", async () => {
    const runtime = new SettlementRuntime();
    communityPhysicalState(store)
      .forCitizen("citizen_atlas")
      .grantAsset(physicalBlockKey("overworld", pos), "citizen_theo");
    let release!: () => void;
    vi.mocked(depositItems).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(ok({ deposited: 3, contents: { oak_log: 3 }, position: pos }, 1));
        }),
    );
    const first = executePlan(
      await ctx("citizen_atlas", "overworld"),
      plan,
      store,
      new EventBus(),
      runtime,
    );
    const second = await executePlan(
      await ctx("citizen_theo", "overworld"),
      plan,
      store,
      new EventBus(),
      runtime,
    );
    expect(second.success).toBe(false);
    if (!second.success) expect(second.code).toBe("CONTAINER_BUSY");
    release();
    expect((await first).success).toBe(true);
    expect(vi.mocked(depositItems)).toHaveBeenCalledOnce();
  });
});
