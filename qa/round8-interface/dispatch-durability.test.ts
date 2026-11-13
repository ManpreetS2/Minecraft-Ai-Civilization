import { expect, it } from "vitest";
import { createActionBoundary } from "../../packages/agent-core/src/action-boundary.js";
import { executePlan } from "../../packages/agent-core/src/executor.js";
import { SettlementRuntime } from "../../packages/agent-core/src/settlement-runtime.js";
import { homeRig } from "../v103/support/home.js";
import { installInstantNavigation } from "../v103/support/offline-body.js";

it("an intent persistence fault rolls back standalone dispatch persistence and prevents the physical click", async () => {
  const restore = installInstantNavigation();
  const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: 4, carry: 0, windowMs: 1 });
  try {
    h.r.store.db.exec(`CREATE TRIGGER fail_intent BEFORE INSERT ON pending_physical_transfers
      BEGIN SELECT RAISE(ABORT, 'offline simulated intent write failure'); END`);
    const result = await createActionBoundary(() => h.r.bot._client).run("withdraw", signal => executePlan({
      body: h.r.body, bot: h.r.bot as never, events: h.bus, citizenId: h.r.id,
      runId: "durability-run", timeoutMs: 5_000, signal,
    }, {
      action: "withdrawItems", task: "withdraw_personal", source: "planner", reason: "offline durability test",
      item: "cobblestone", count: 2,
    } as never, h.r.store, h.bus, new SettlementRuntime()), { timeoutMs: 8_000 });
    expect(result.success).toBe(false);
    expect(h.seen.filter(e => e.type === "ItemWithdrawn" || e.type === "ItemDeposited")).toHaveLength(0);
    expect(h.r.store.db.prepare("SELECT count(*) AS n FROM pending_physical_transfers").get()).toEqual({ n: 0 });
    expect(h.r.store.listAllEventsForObserver().filter(e => e.type === "ActionStarted")).toHaveLength(0);
    expect(h.r.bot.inventory.items().filter(i => i.name === "cobblestone").reduce((sum, i) => sum + i.count, 0)).toBe(0);
  } finally {
    h.r.store.close();
    restore();
  }
});
