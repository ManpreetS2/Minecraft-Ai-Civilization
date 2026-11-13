/* eslint-disable @typescript-eslint/no-explicit-any */
// Claude 2 Round 10 independent adversarial probes of the #180 721dac8c pending-transfer consumer and decision binding.
// Offline, scratch overlay only. [DESIRED] = property I expect; [CHARACTERIZATION] = records current behaviour.
import { afterEach, describe, expect, it } from "vitest";
import { createEvent } from "../../packages/shared/src/index.js";
import { CivilizationStore } from "../../packages/agent-core/src/store.js";
import { claimHome } from "../../packages/agent-core/src/homes.js";
import { communityPhysicalState, physicalBlockKey } from "../../packages/agent-core/src/community-physical-state.js";
import { beginPendingTransfer, pendingTransfers, reconcilePendingTransfers, recordPhysicalReceipt } from "../../packages/agent-core/src/pending-transfers.js";
import { runtimeDecisionBinding } from "../../packages/cognition/src/routing/index.js";

const stores: CivilizationStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) if (s.isOpen()) s.close(); });
const pos = { x: 10, y: 64, z: 10 };
const audit = { actor: "orchestrator-config" as const, reason: "c2 r10" };

function fixture(opts: { openDelayMs?: number } = {}) {
  const store = new CivilizationStore(":memory:"); stores.push(store);
  const s = store.getSettlement(); s.storage = pos; s.storageContents = { bread: 4 }; store.saveSettlement(s);
  let read: () => any[] = () => [{ name: "bread", count: 3 }];
  let opened = 0;
  const ctx: any = {
    runId: "run", citizenId: "citizen_atlas", actionId: "action", timeoutMs: 5_000,
    body: { position: () => pos },
    bot: { game: { dimension: "overworld" }, blockAt: () => ({ name: "chest" }),
      openContainer: async () => { opened++; if (opts.openDelayMs) await new Promise((r) => setTimeout(r, opts.openDelayMs)); return { containerItems: () => read(), close() {} }; } },
  };
  const started = (actionId: string) => store.appendEvent(createEvent("ActionStarted", { runId: "run", actionId }, "citizen_atlas"));
  started("action");
  const intent = (transferId: string, extra: Record<string, unknown> = {}) => ({ transferId, direction: "withdraw" as const, item: "bread", citizenBefore: 0, containerBefore: 4, position: pos, access: "communal" as const, ...extra });
  const receipt = (actionId: string, transferId: string) => store.appendEvent(createEvent("SystemIncident", { kind: "AbandonedTransferObservation", runId: "run", actionId, transferId, count: null, measurementStatus: "UNKNOWN", reconciliation: "PENDING", authoritativeStorageUpdated: false }, "citizen_atlas"));
  return { store, ctx, started, intent, receipt, opened: () => opened, setRead: (f: () => any[]) => { read = f; } };
}
const state = (store: CivilizationStore) => store.db.prepare("SELECT transfer_id, state FROM pending_physical_transfers ORDER BY rowid").all() as Array<{ transfer_id: string; state: string }>;

describe("R10-Q bounded queue liveness", () => {
  it("[DESIRED] 8 permanently ineligible rows (other dimension) must not starve a 9th eligible row forever", async () => {
    const f = fixture();
    for (let i = 0; i < 8; i++) {
      const a = `nether-${i}`; f.started(a);
      beginPendingTransfer(f.store, { ...f.ctx, actionId: a, bot: { ...f.ctx.bot, game: { dimension: "the_nether" } } }, f.intent(`t-nether-${i}`));
      f.receipt(a, `t-nether-${i}`);
    }
    beginPendingTransfer(f.store, f.ctx, f.intent("t-eligible")); f.receipt("action", "t-eligible");
    for (let tick = 0; tick < 5; tick++) await reconcilePendingTransfers(f.ctx, f.store);
    const rows = state(f.store);
    console.log("R10-Q starvation:", JSON.stringify({ opened: f.opened(), eligible: rows.find((r) => r.transfer_id === "t-eligible") }));
    expect(rows.find((r) => r.transfer_id === "t-eligible")!.state).toBe("REFRESHED");
  });
  it("[CHARACTERIZATION] 8 eligible rows for the SAME chest open it 8 times at one action start; latency adds up before the action body runs", async () => {
    const f = fixture({ openDelayMs: 250 });
    for (let i = 0; i < 8; i++) { const a = `a-${i}`; f.started(a); beginPendingTransfer(f.store, { ...f.ctx, actionId: a }, f.intent(`t-${i}`)); f.receipt(a, `t-${i}`); }
    const t0 = Date.now(); await reconcilePendingTransfers(f.ctx, f.store); const took = Date.now() - t0;
    console.log("R10-Q latency:", JSON.stringify({ opened: f.opened(), tookMs: took, refreshed: state(f.store).filter((r) => r.state === "REFRESHED").length }));
    expect(f.opened()).toBeGreaterThan(0);
  });
});

describe("R10-R restart / generation ownership", () => {
  it("[CHARACTERIZATION] a receipt-less write-ahead row after an in-process store reopen (same module generation) is never refreshed", async () => {
    const f = fixture();
    beginPendingTransfer(f.store, f.ctx, f.intent("t-crash")); // click issued, process 'stops' before any receipt
    for (let i = 0; i < 3; i++) await reconcilePendingTransfers(f.ctx, f.store);
    console.log("R10-R in-process restart:", JSON.stringify({ opened: f.opened(), rows: state(f.store) }));
    expect(state(f.store)[0]!.state).toBe("PENDING");
  });
  it("[CHARACTERIZATION] a new run id after restart does not see the previous run's pending rows (run-scoped by design)", () => {
    const f = fixture();
    beginPendingTransfer(f.store, f.ctx, f.intent("t-prev")); f.receipt("action", "t-prev");
    expect(pendingTransfers(f.store, "run", "citizen_atlas")).toHaveLength(1);
    expect(pendingTransfers(f.store, "new-random-run", "citizen_atlas")).toHaveLength(0);
  });
});

describe("R10-I idempotency / receipts", () => {
  it("[DESIRED] the same receipt event appended twice (same id) is rejected atomically and the row is not double-counted", () => {
    const f = fixture();
    beginPendingTransfer(f.store, f.ctx, f.intent("t-dup"));
    const e = createEvent("SystemIncident", { kind: "AbandonedTransferObservation", runId: "run", actionId: "action", transferId: "t-dup", count: null, reconciliation: "PENDING" }, "citizen_atlas");
    f.store.appendEvent(e);
    const rev1 = (f.store.db.prepare("SELECT revision FROM pending_physical_transfers").get() as any).revision;
    expect(() => f.store.appendEvent(e)).toThrow();
    const rev2 = (f.store.db.prepare("SELECT revision FROM pending_physical_transfers").get() as any).revision;
    expect(rev2).toBe(rev1); expect(state(f.store)[0]!.state).toBe("PENDING");
  });
  it("[DESIRED] a success event for a transfer whose row already holds a pending receipt quarantines (never silently SUCCESS)", () => {
    const f = fixture();
    beginPendingTransfer(f.store, f.ctx, f.intent("t-mix")); f.receipt("action", "t-mix");
    f.store.appendEvent(createEvent("ItemWithdrawn", { runId: "run", actionId: "action", transferId: "t-mix", item: "bread", count: 1 }, "citizen_atlas"));
    expect(state(f.store)[0]!.state).toBe("QUARANTINED");
  });
  it("[DESIRED] a receipt naming another citizen's run/action/transfer cannot settle this citizen's row", () => {
    const f = fixture();
    beginPendingTransfer(f.store, f.ctx, f.intent("t-own"));
    f.store.appendEvent(createEvent("ItemWithdrawn", { runId: "run", actionId: "action", transferId: "t-own", item: "bread", count: 1 }, "citizen_maya"));
    expect(state(f.store)[0]!.state).toBe("PENDING");
  });
  it("[DESIRED] write-ahead rejects non-integer / negative intents and a dispatch from another run", () => {
    const f = fixture();
    expect(() => beginPendingTransfer(f.store, f.ctx, f.intent("t-bad", { containerBefore: "4" }) as any)).toThrow();
    expect(() => beginPendingTransfer(f.store, f.ctx, f.intent("t-bad2", { citizenBefore: -1 }))).toThrow();
    expect(() => beginPendingTransfer(f.store, { ...f.ctx, runId: "other" }, f.intent("t-bad3"))).toThrow(/dispatch/);
    expect(state(f.store)).toHaveLength(0);
  });
  it("[DESIRED] recordPhysicalReceipt ignores unbound events (missing ids) without throwing", () => {
    const f = fixture();
    expect(() => recordPhysicalReceipt(f.store, createEvent("ItemWithdrawn", { item: "bread", count: 1 }, "citizen_atlas"))).not.toThrow();
  });
});

describe("R10-P privacy and access revocation in the community path", () => {
  function community(f: ReturnType<typeof fixture>) {
    f.store.upsertCommunity("north", "North", audit);
    for (const id of ["citizen_atlas", "citizen_bea"]) {
      f.store.upsertCitizen({ id, name: id, minecraftUsername: id.slice(8), createdAt: "2026-01-01T00:00:00.000Z", status: "online" } as never);
      f.store.addCommunityMember("north", id, audit);
    }
    const phys = communityPhysicalState(f.store);
    phys.forCitizen("citizen_atlas").registerAsset("chest", "overworld", pos);
    expect(claimHome(f.store, { citizenId: "citizen_atlas", homeId: "h", origin: { x: 0, y: 64, z: 0 }, entrance: { x: 1, y: 64, z: 0 }, bed: { x: 2, y: 64, z: 2 }, personalChest: pos, storageAccess: "personal" })).toMatchObject({ success: true });
    return { phys, asset: physicalBlockKey("overworld", pos) };
  }
  it("[DESIRED] an ungranted SAME-community member never sees the owner's private refreshed contents", async () => {
    const f = fixture(); const { phys, asset } = community(f);
    beginPendingTransfer(f.store, f.ctx, f.intent("t-p", { access: "personal" })); f.receipt("action", "t-p");
    await reconcilePendingTransfers(f.ctx, f.store);
    expect(phys.forCitizen("citizen_atlas").observedContainerContents(asset)).toEqual({ bread: 3 });
    expect(phys.forCitizen("citizen_bea").observedContainerContents(asset)).toBeUndefined();
    expect(f.store.getSettlement().storageContents).toEqual({ bread: 4 });
    const ev = f.store.listAllEventsForObserver().filter((e) => e.payload.kind === "PendingTransferReconciled");
    expect(ev).toHaveLength(1); expect(JSON.stringify(ev[0]!.payload)).not.toMatch(/bread|"x"|position|contents/);
  });
  it("[DESIRED] owner removed from the community DURING the read: no write, row stays PENDING", async () => {
    const f = fixture(); const { phys, asset } = community(f);
    beginPendingTransfer(f.store, f.ctx, f.intent("t-rev", { access: "personal" })); f.receipt("action", "t-rev");
    f.setRead(() => { f.store.removeCommunityMember("north", "citizen_atlas", audit); return [{ name: "bread", count: 3 }]; });
    let threw: unknown; try { await reconcilePendingTransfers(f.ctx, f.store); } catch (e) { threw = e; }
    console.log("R10-P revoke-during-read:", JSON.stringify({ threw: threw ? String(threw) : null, rows: state(f.store) }));
    expect(threw).toBeUndefined();
    expect(state(f.store)[0]!.state).toBe("PENDING");
    expect(f.store.db.prepare("SELECT contents_json FROM physical_asset_contents WHERE resource_key=?").get(asset)).toBeUndefined();
    void phys;
  });
  it("[DESIRED] personal home claim released DURING the read (no community): nothing written, row not REFRESHED", async () => {
    const f = fixture();
    expect(claimHome(f.store, { citizenId: "citizen_atlas", homeId: "h", origin: { x: 0, y: 64, z: 0 }, entrance: { x: 1, y: 64, z: 0 }, bed: { x: 2, y: 64, z: 2 }, personalChest: pos, storageAccess: "personal" })).toMatchObject({ success: true });
    beginPendingTransfer(f.store, f.ctx, f.intent("t-home", { access: "personal" })); f.receipt("action", "t-home");
    f.setRead(() => { try { f.store.db.prepare("DELETE FROM home_memberships").run(); f.store.db.prepare("DELETE FROM homes").run(); (globalThis as any).__del = "ok"; } catch (e) { (globalThis as any).__del = String(e); } return [{ name: "bread", count: 3 }]; });
    let threw: unknown; try { await reconcilePendingTransfers(f.ctx, f.store); } catch (e) { threw = e; }
    console.log("R10-P home-release-during-read:", JSON.stringify({ del: (globalThis as any).__del, homes: (f.store.db.prepare("SELECT count(*) n FROM homes").get() as any).n, threw: threw ? String(threw) : null, rows: state(f.store) }));
    expect(f.store.getSettlement().storageContents).toEqual({ bread: 4 });
  });
  it("[CHARACTERIZATION] a row whose access was revoked BEFORE reconcile stays PENDING forever (no terminal state)", async () => {
    const f = fixture(); community(f);
    beginPendingTransfer(f.store, f.ctx, f.intent("t-gone", { access: "personal" })); f.receipt("action", "t-gone");
    f.store.removeCommunityMember("north", "citizen_atlas", audit);
    for (let i = 0; i < 3; i++) await reconcilePendingTransfers(f.ctx, f.store);
    console.log("R10-P revoked-before:", JSON.stringify({ opened: f.opened(), rows: state(f.store) }));
    expect(f.opened()).toBe(0);
  });
});

describe("R10-D decision binding is out-of-band", () => {
  it("[DESIRED] a decision object, its spread copy and a model-shaped decision carrying binding fields have no runtime binding", () => {
    const forged: any = { goal: "gather_food", reason: "x", decisionBinding: { runId: "run", citizenId: "citizen_atlas", correlationId: "c", sessionId: "s", provider: "p", model: "m", family: "gpt" }, decisionCorrelationId: "c" };
    expect(runtimeDecisionBinding(forged)).toBeUndefined();
    expect(runtimeDecisionBinding({ ...forged })).toBeUndefined();
  });
});
