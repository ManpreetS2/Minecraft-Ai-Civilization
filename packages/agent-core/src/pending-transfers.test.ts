import { claimHome } from "./homes.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createEvent } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { CivilizationStore } from "./store.js";
import {
  beginPendingTransfer,
  pendingTransfers,
  reconcilePendingTransfers,
  type TransferIntent,
} from "./pending-transfers.js";

const stores: CivilizationStore[] = [],
  dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) if (s.isOpen()) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const pos = { x: 10, y: 64, z: 10 };
function fixture(file = ":memory:") {
  const store = new CivilizationStore(file);
  stores.push(store);
  const settlement = store.getSettlement();
  settlement.storage = pos;
  settlement.storageContents = { bread: 4 };
  store.saveSettlement(settlement);
  let read = () => [{ name: "bread", count: 3 }];
  let opened = 0;
  const ctx = {
    runId: "run",
    citizenId: "citizen_atlas",
    actionId: "action",
    timeoutMs: 500,
    body: { position: () => pos },
    bot: {
      game: { dimension: "overworld" },
      blockAt: () => ({ name: "chest" }),
      openContainer: async () => {
        opened++;
        return { containerItems: () => read(), close() {} };
      },
    },
  } as unknown as SkillContext;
  const intent: TransferIntent = {
    transferId: "transfer",
    direction: "withdraw",
    item: "bread",
    citizenBefore: 0,
    containerBefore: 4,
    position: pos,
    access: "communal",
  };
  store.appendEvent(
    createEvent("ActionStarted", { runId: "run", actionId: "action" }, ctx.citizenId),
  );
  return {
    store,
    ctx,
    intent,
    opened: () => opened,
    setRead: (f: typeof read) => {
      read = f;
    },
  };
}
function pending(f: ReturnType<typeof fixture>) {
  beginPendingTransfer(f.store, f.ctx, f.intent);
  const event = createEvent(
    "SystemIncident",
    {
      kind: "AbandonedTransferObservation",
      runId: "run",
      actionId: "action",
      transferId: f.intent.transferId,
      count: null,
      measurementStatus: "UNKNOWN",
      authoritativeStorageUpdated: false,
      reconciliation: "PENDING",
    },
    f.ctx.citizenId,
  );
  f.store.appendEvent(event);
  return event;
}
it("persists intent before a click/receipt and preserves it across store restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-transfer-"));
  dirs.push(dir);
  const file = join(dir, "runtime.sqlite");
  const f = fixture(file);
  beginPendingTransfer(f.store, f.ctx, f.intent);
  f.store.close();
  const reopened = new CivilizationStore(file);
  stores.push(reopened);
  expect(pendingTransfers(reopened, "run", "citizen_atlas")).toHaveLength(1);
  expect(pendingTransfers(reopened, "run", "citizen_maya")).toHaveLength(0);
  expect(pendingTransfers(reopened, "other-run", "citizen_atlas")).toHaveLength(0);
});
it("fresh authorized snapshot applies once without changing unknown count or creating late success", async () => {
  const f = fixture();
  const e = pending(f);
  await reconcilePendingTransfers(f.ctx, f.store);
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.opened()).toBe(1);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 3 });
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(0);
  const events = f.store.listAllEventsForObserver();
  expect(events.find((x) => x.id === e.id)?.payload.count).toBeNull();
  expect(events.filter((x) => x.payload.kind === "PendingTransferReconciled")).toHaveLength(1);
  expect(events.filter((x) => ["ActionCompleted", "ItemWithdrawn"].includes(x.type))).toHaveLength(
    0,
  );
});
it("a newer observation winning during the read is never overwritten", async () => {
  const f = fixture();
  pending(f);
  f.setRead(() => {
    const s = f.store.getSettlement();
    s.storageContents = { bread: 99 };
    f.store.saveSettlement(s);
    return [{ name: "bread", count: 3 }];
  });
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 99 });
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
});
it("unknown views stay pending and never become zero", async () => {
  const f = fixture();
  pending(f);
  f.setRead(() => {
    throw new Error("disconnect");
  });
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 4 });
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
});
it("cancellation, foreign run, dimension and a distant body cannot refresh or open the chest", async () => {
  const f = fixture();
  pending(f);
  const ac = new AbortController();
  ac.abort();
  for (const patch of [
    { signal: ac.signal },
    { runId: "foreign" },
    { bot: { ...f.ctx.bot, game: { dimension: "the_nether" } } },
    { body: { position: () => ({ x: 100, y: 64, z: 100 }) } },
  ]) {
    await reconcilePendingTransfers({ ...f.ctx, ...patch } as SkillContext, f.store);
  }
  expect(f.opened()).toBe(0);
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
});
it("a second physical receipt for the same claim quarantines it while preserving both incident records", async () => {
  const f = fixture();
  const e = pending(f);
  f.store.appendEvent({ ...e, id: "second-receipt" });
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.opened()).toBe(0);
  expect(f.store.db.prepare("SELECT state FROM pending_physical_transfers").get()).toEqual({
    state: "QUARANTINED",
  });
  expect(
    f.store
      .listAllEventsForObserver()
      .filter((x) => x.payload.kind === "AbandonedTransferObservation"),
  ).toHaveLength(2);
});
it("a currently issued operation without a terminal receipt is never treated as settled", async () => {
  const f = fixture();
  beginPendingTransfer(f.store, f.ctx, f.intent);
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.opened()).toBe(0);
});
it("a previous process's write-ahead intent can be refreshed after restart without inventing movement", async () => {
  const f = fixture();
  beginPendingTransfer(f.store, f.ctx, f.intent);
  // Simulate the serialized owner token from a terminated process, never mutate production recovery policy.
  const row = f.store.db.prepare("SELECT intent_json FROM pending_physical_transfers").get() as {
    intent_json: string;
  };
  f.store.db
    .prepare("UPDATE pending_physical_transfers SET intent_json=?")
    .run(JSON.stringify({ ...JSON.parse(row.intent_json), ownerGeneration: "previous-process" }));
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 3 });
  expect(f.opened()).toBe(1);
});
it("a forged dispatch reference cannot create a write-ahead transfer", () => {
  const f = fixture();
  expect(() =>
    beginPendingTransfer(f.store, { ...f.ctx, actionId: "model-supplied" }, f.intent),
  ).toThrow(/dispatch/);
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(0);
});

it("private community observations never refresh another citizen's scope", async () => {
  const f = fixture();
  const audit = { actor: "orchestrator-config" as const, reason: "offline privacy test" };
  f.store.upsertCommunity("north", "North", audit);
  f.store.upsertCommunity("south", "South", audit);
  f.store.addCommunityMember("north", "citizen_atlas", audit);
  f.store.addCommunityMember("south", "citizen_maya", audit);
  const physical = communityPhysicalState(f.store),
    owner = physical.forCitizen("citizen_atlas"),
    other = physical.forCitizen("citizen_maya");
  owner.registerAsset("chest", "overworld", pos);
  const asset = physicalBlockKey("overworld", pos);
  expect(
    claimHome(f.store, {
      citizenId: "citizen_atlas",
      homeId: "pending-home",
      origin: { x: 0, y: 64, z: 0 },
      entrance: { x: 1, y: 64, z: 0 },
      bed: { x: 2, y: 64, z: 2 },
      personalChest: pos,
      storageAccess: "personal",
    }),
  ).toMatchObject({ success: true });
  f.intent.access = "personal";
  pending(f);
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(owner.observedContainerContents(asset)).toEqual({ bread: 3 });
  expect(other.observedContainerContents(asset)).toBeUndefined();
  expect(pendingTransfers(f.store, "run", "citizen_maya")).toHaveLength(0);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 4 });
});
it("community revision races and revoked access preserve pending state instead of stale writes", async () => {
  const f = fixture();
  const audit = { actor: "orchestrator-config" as const, reason: "offline CAS test" };
  f.store.upsertCommunity("north", "North", audit);
  f.store.addCommunityMember("north", "citizen_atlas", audit);
  const owner = communityPhysicalState(f.store).forCitizen("citizen_atlas");
  owner.registerAsset("chest", "overworld", pos);
  const asset = physicalBlockKey("overworld", pos);
  expect(
    claimHome(f.store, {
      citizenId: "citizen_atlas",
      homeId: "pending-home",
      origin: { x: 0, y: 64, z: 0 },
      entrance: { x: 1, y: 64, z: 0 },
      bed: { x: 2, y: 64, z: 2 },
      personalChest: pos,
      storageAccess: "personal",
    }),
  ).toMatchObject({ success: true });
  f.intent.access = "personal";
  pending(f);
  f.setRead(() => {
    owner.recordContainerObservation(asset, { bread: 99 });
    return [{ name: "bread", count: 3 }];
  });
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(owner.observedContainerContents(asset)).toEqual({ bread: 99 });
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
});
it("malformed snapshot counts remain pending rather than being coerced to zero", async () => {
  const f = fixture();
  pending(f);
  f.setRead(() => [{ name: "bread", count: null }] as never);
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.store.getSettlement().storageContents).toEqual({ bread: 4 });
  expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
});

it("eight inaccessible rows cannot starve a later eligible receipt, including after reopening the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-fairness-"));
  dirs.push(dir);
  const file = join(dir, "runtime.sqlite");
  const f = fixture(file);
  for (let i = 0; i < 9; i++) {
    f.intent.transferId = `transfer-${i}`;
    f.ctx.bot.game.dimension = i < 8 ? "the_nether" : "overworld";
    pending(f);
  }
  await reconcilePendingTransfers(f.ctx, f.store);
  expect(f.opened()).toBe(0);
  f.store.close();
  const reopened = new CivilizationStore(file);
  stores.push(reopened);
  await reconcilePendingTransfers(f.ctx, reopened);
  expect(f.opened()).toBe(1);
  expect(reopened.getSettlement().storageContents).toEqual({ bread: 3 });
  expect(reopened.db.prepare("SELECT state FROM pending_physical_transfers WHERE transfer_id='transfer-8'").get())
    .toEqual({ state: "REFRESHED" });
});
