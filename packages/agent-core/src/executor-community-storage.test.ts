/** Executor authorization bridge tests; transfer results are simulated, not physical proof. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, ok } from "@civ/shared";
import { depositItems, withdrawItems, type SkillContext } from "@civ/skills";
import { CivilizationStore } from "./store.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";

vi.mock("@civ/skills", async (original) => ({
  ...await original<typeof import("@civ/skills")>(),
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
  communityPhysicalState(store).forCitizen("citizen_atlas").registerAsset("chest", "overworld", pos);
  vi.mocked(depositItems).mockReset();
  vi.mocked(withdrawItems).mockReset();
  vi.mocked(withdrawItems).mockResolvedValue(ok({ item: "oak_log", count: 1, contents: { oak_log: 2 } }, 1));
  vi.mocked(depositItems).mockResolvedValue(ok({ deposited: 3, contents: { oak_log: 3 }, position: pos }, 1));
});
afterEach(() => store.close());
async function ctx(id: string, dimension?: string): Promise<SkillContext> {
  const fx = await loadCraftFixture({ trees: [] });
  fx.ctx.citizenId = id;
  Object.assign(fx.ctx.bot, { game: { dimension }, blockAt: () => ({ name: "chest" }) });
  fx.items.push({ name: "oak_log", count: 3 });
  return fx.ctx;
}
const plan = { action: "depositItems", task: "deposit", goal: "storage", source: "planner" as const, reason: "test", priority: 1 };

describe("executor scoped communal storage bridge", () => {
  it("allows an authorized withdrawal without publishing community inventory globally", async () => {
    const before = store.getSettlement();
    const withdrawal = { ...plan, action: "withdrawItems", item: "oak_log", count: 1 };
    expect((await executePlan(await ctx("citizen_atlas", "overworld"), withdrawal, store, new EventBus())).success).toBe(true);
    expect(withdrawItems).toHaveBeenCalledOnce();
    expect(store.getSettlement()).toEqual(before);
    expect((await executePlan(await ctx("citizen_theo", "overworld"), withdrawal, store, new EventBus())).success).toBe(false);
    expect(withdrawItems).toHaveBeenCalledOnce();
  });
  it("passes authenticated dimension and preserves legacy and communal inventory after an authorized transfer", async () => {
    const before = store.getSettlement();
    const physical = communityPhysicalState(store).forCitizen("citizen_atlas");
    const result = await executePlan(await ctx("citizen_atlas", "minecraft:overworld"), plan, store, new EventBus());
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
    expect((await executePlan(await ctx("citizen_theo", "overworld"), plan, store, new EventBus())).success).toBe(true);
    expect(depositItems).toHaveBeenCalledOnce();
    expect(store.getSettlement()).toEqual(before);
  });
  it.each([undefined, "the_nether"])("does not use the owned chest in an unbound or different dimension: %s", async (dimension) => {
    // No chest item: no placement fallback; the transfer itself must remain uncalled.
    const actor = await ctx("citizen_atlas", dimension);
    const result = await executePlan(actor, plan, store, new EventBus());
    expect(result.success).toBe(false);
    expect(depositItems).not.toHaveBeenCalled();
  });
  it("does not use a rival's ungranted chest", async () => {
    expect((await executePlan(await ctx("citizen_theo", "overworld"), plan, store, new EventBus())).success).toBe(false);
    expect(depositItems).not.toHaveBeenCalled();
  });
  it("holds a shared chest claim until the transfer finishes", async () => {
    const runtime = new SettlementRuntime();
    communityPhysicalState(store).forCitizen("citizen_atlas").grantAsset(physicalBlockKey("overworld", pos), "citizen_theo");
    let release!: () => void;
    vi.mocked(depositItems).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(ok({ deposited: 3, contents: { oak_log: 3 }, position: pos }, 1));
    }));
    const first = executePlan(await ctx("citizen_atlas", "overworld"), plan, store, new EventBus(), runtime);
    const second = await executePlan(await ctx("citizen_theo", "overworld"), plan, store, new EventBus(), runtime);
    expect(second.success).toBe(false);
    if (!second.success) expect(second.code).toBe("CONTAINER_BUSY");
    release();
    expect((await first).success).toBe(true);
    expect(vi.mocked(depositItems)).toHaveBeenCalledOnce();
  });

});
