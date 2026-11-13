// QA Round 7 / Mission 2: adjudicated replacement assertions for the original QA103 (five selector failures) and QA78 (bread-zero + two result clauses).
// STRICTER than Codex's #162 replacements: each replacement keeps every physical protection of its original AND checks direction, count, contents, access, position, measurementStatus,
// persistence equality, correlation join and honest PENDING. Original QA103/QA78 files are never edited; this suite sits beside them.
// Meant to be GREEN only where production meets the full contract (#173) and RED on production that does not (#162's #154 tree), so approval is evidence-based.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, type SimEvent } from "../../../packages/shared/src/index.js";
import { withdrawItem } from "../../../packages/skills/src/inventory-service.js";
import { installInstantNavigation, offlineBody, skillContext, sleep } from "../../v103/support/offline-body.js";
import { installSlowChest } from "../../v103/support/slow-world.js";
import { CHEST, homeRig, type Purpose } from "../../v103/support/home.js";

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());
type Seen = { type: string; at: number; payload?: unknown };
const P = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>;
const isReceipt = (e: Seen) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation";
const pendingAny = (seen: Seen[]) => seen.filter((e) => e.type === "SystemIncident" && P(e).reconciliation === "PENDING");

const CASES: Array<{ task: string; purpose: Purpose; action: "depositItems" | "withdrawItems"; carry: number; stock: number }> = [
  { task: "deposit_personal", purpose: "personal", action: "depositItems", carry: 4, stock: 0 },
  { task: "withdraw_personal", purpose: "personal", action: "withdrawItems", carry: 0, stock: 4 },
  { task: "deposit_household", purpose: "household", action: "depositItems", carry: 4, stock: 0 },
  { task: "withdraw_household", purpose: "household", action: "withdrawItems", carry: 0, stock: 4 },
];

describe("A. QA103 deadline cases (replace: deposit_personal, withdraw_personal, deposit_household; extra: withdraw_household)", () => {
  for (const c of CASES) it(`${c.task}: one fully consistent physical receipt, no late success, conservation, no rollback, unchanged projection, honest PENDING`, async () => {
    const h = homeRig({ purpose: c.purpose, item: "cobblestone", type: 4, carry: c.carry, chestStock: c.stock, windowMs: 450 });
    h.bus.on((e) => h.r.manager.events.emit(e));               // same forwarding as the #162 replacements: real manager event bus -> real SQLite
    const snapshot = () => JSON.stringify([h.r.store.getSettlement(), h.r.store.getCitizenHome(h.r.id)]); const before = snapshot();
    const result = await h.run(c.task, c.action, 60, "cobblestone", 1); const returnedAt = Date.now(); await sleep(3_300);
    expect(result.success).toBe(false);
    // no duplicated physical receipts, and no second pending record of any kind
    const receipts = h.seen.filter(isReceipt); expect(receipts).toHaveLength(1); expect(pendingAny(h.seen)).toHaveLength(1);
    expect(h.seen.filter((e) => e.type === "SystemIncident" && P(e).kind === "AbandonedActionObservation")).toHaveLength(0);
    const p = P(receipts[0]!);
    // consistent direction / item / access / position / contents / count
    const withdraw = c.action === "withdrawItems"; const finalHeld = h.r.bot.count("cobblestone"); const finalStock = h.chest.stock;
    expect(p.direction).toBe(withdraw ? "withdraw" : "deposit"); expect(p.item).toBe("cobblestone"); expect(p.access).toBe(c.purpose); expect(p.position).toEqual(CHEST);
    expect(p.measurementStatus).toBe("CONFIRMED_MOVEMENT");
    const cDelta = withdraw ? (p.citizenAfter as number) - (p.citizenBefore as number) : (p.citizenBefore as number) - (p.citizenAfter as number);
    const kDelta = withdraw ? (p.containerBefore as number) - (p.containerAfter as number) : (p.containerAfter as number) - (p.containerBefore as number);
    expect(cDelta).toBeGreaterThan(0); expect(kDelta).toBe(cDelta); expect(p.count).toBe(cDelta);
    expect(p.citizenAfter).toBe(finalHeld); expect(p.containerAfter).toBe(finalStock);       // the receipt agrees with the physical world, nothing rolled back or invented
    expect(p.contents).toEqual({ cobblestone: finalStock });
    // protections of the originals
    expect(finalHeld + finalStock).toBe(4);
    expect(h.seen.filter((e) => e.at > returnedAt).some((e) => ["ItemDeposited", "ItemWithdrawn", "ActionCompleted"].includes(e.type))).toBe(false);
    expect(h.seen.some((e) => ["ItemDeposited", "ItemWithdrawn", "ActionCompleted"].includes(e.type))).toBe(false);
    expect(snapshot()).toBe(before);                                                         // authoritative storage / home projection never written
    expect(p.authoritativeStorageUpdated).toBe(false); expect(p.reconciliation).toBe("PENDING");
    for (const e of pendingAny(h.seen)) expect(P(e).authoritativeStorageUpdated).toBe(false);
    expect(h.seen.some((e) => e.type === "SystemIncident" && /RESOLVED|RECONCILED/i.test(String(P(e).reconciliation)))).toBe(false);   // honest unresolved status: nothing claims completion
    // persistence + correlation
    const persisted = h.r.store.recentEvents(200).filter((e) => e.type === "SystemIncident" && (e.payload as Record<string, unknown>).kind === "AbandonedTransferObservation");
    expect(persisted).toHaveLength(1); expect(persisted[0]!.payload).toEqual(receipts[0]!.payload);
    expect(typeof p.actionId).toBe("string"); expect(typeof p.transferId).toBe("string");
    const started = h.seen.filter((e) => e.type === "ActionStarted" && P(e).actionId === p.actionId); expect(started).toHaveLength(1);
  }, 30_000);

  it("QA103-I1 replacement: one pending physical receipt and zero cancellation wrappers; the cancelled command result is never a second movement", async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, carry: 4, chestStock: 0, windowMs: 450 });
    await h.run("deposit_personal", "depositItems", 60, "cobblestone"); await sleep(3_300);
    expect(h.seen.filter(isReceipt)).toHaveLength(1); expect(pendingAny(h.seen)).toHaveLength(1);
    expect(h.seen.filter((e) => P(e).kind === "AbandonedActionObservation")).toHaveLength(0);
  }, 30_000);
  it("QA103 direct-signal replacement: cancelled, one consistent physical receipt, no success terminal, conserved", async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, carry: 4, chestStock: 0, windowMs: 150 });
    const ac = new AbortController(); setTimeout(() => ac.abort(), 50); const r = await h.direct("deposit_personal", "depositItems", ac.signal); await sleep(3_200);
    expect(r.success).toBe(false); const rec = h.seen.filter(isReceipt); expect(rec).toHaveLength(1); const p = P(rec[0]!);
    expect(p.direction).toBe("deposit"); expect(p.access).toBe("personal"); expect(p.count).toBe(4 - h.r.bot.count("cobblestone")); expect(p.authoritativeStorageUpdated).toBe(false);
    expect(h.r.bot.count("cobblestone") + h.chest.stock).toBe(4); expect(h.seen.some((e) => ["ItemDeposited", "ActionCompleted"].includes(e.type))).toBe(false);
  }, 30_000);
  it("ORIGINAL clauses that still apply unchanged: caller abort mid-window for every case, and a pre-aborted signal, emit no success and conserve", async () => {
    for (const c of CASES) {
      const h = homeRig({ purpose: c.purpose, item: "cobblestone", type: 4, carry: c.carry, chestStock: c.stock, windowMs: 150 });
      const r = await h.runAborted(c.task, c.action, 60, "cobblestone", 1); await sleep(3_000);
      expect(r.success, c.task).toBe(false); expect(h.seen.some((e) => ["ItemDeposited", "ItemWithdrawn", "ActionCompleted"].includes(e.type)), c.task).toBe(false); expect(h.r.bot.count("cobblestone") + h.chest.stock).toBe(4);
      expect(h.seen.filter(isReceipt), c.task).toHaveLength(1);
    }
    const p = homeRig({ purpose: "personal", item: "cobblestone", type: 4, carry: 4, chestStock: 0, windowMs: 150 });
    const r = await p.runPreAborted("deposit_personal", "depositItems", "cobblestone"); await sleep(300);
    expect(r.success).toBe(false); expect(p.chest.stock).toBe(0); expect(p.r.bot.count("cobblestone")).toBe(4); expect(p.seen.filter((e) => P(e).reconciliation === "PENDING")).toEqual([]);
  }, 60_000);
});

describe("B. QA78 skill-level withdraw: bread-zero and the two result clauses (obsolete BY CONTRACT) while every other clause still applies", () => {
  async function run(t: number) {
    const body = offlineBody(); const bot = body.fake; bot.blocks.set("4,64,4", { name: "chest" });
    const chest = installSlowChest(bot, { item: "cobblestone", type: 4, withdrawMs: 120 });
    const bus = new EventBus(); const events: SimEvent[] = []; const times = new Map<string, number>(); bus.on((e) => { events.push(e); times.set(e.id, Date.now()); });
    const abort = new AbortController();
    const pending = withdrawItem({ ...skillContext(body, { signal: abort.signal, timeoutMs: 5_000 }), events: bus } as never, "cobblestone", 2, { x: 4, y: 64, z: 4 });
    await sleep(t); const abortedAt = Date.now(); abort.abort(); const result = await pending; await sleep(300);
    return { bot, chest, result, events, times, abortedAt };
  }
  it("abort at 0..220 ms: a moved transfer is NEVER reported as an ItemWithdrawn success; if movement happened the result is non-success AND exactly one CONFIRMED_MOVEMENT receipt carries count == moved; no window click after abort; no success without movement", async () => {
    const problems: string[] = [];
    for (const t of [0, 20, 60, 100, 130, 160, 220]) {
      const r = await run(t); const moved = 4 - r.chest.stock; const rec = r.events.filter((e) => e.type === "SystemIncident" && (e.payload as Record<string, unknown>).kind === "AbandonedTransferObservation");
      if (r.events.some((e) => e.type === "ItemWithdrawn" && (r.times.get(e.id) ?? 0) > r.abortedAt)) problems.push(`abort@${t}: ItemWithdrawn after abort`);
      if (r.chest.windowClicks.some((c) => c > r.abortedAt)) problems.push(`abort@${t}: window click after abort`);
      if (moved === 0 && r.result.success) problems.push(`abort@${t}: success but nothing moved`);
      if (moved > 0 && !r.result.success) {
        if (rec.length !== 1) problems.push(`abort@${t}: moved ${moved}, result ${r.result.code}, receipts=${rec.length}`);
        else { const p = rec[0]!.payload as Record<string, unknown>; if (p.measurementStatus !== "CONFIRMED_MOVEMENT" || p.count !== moved) problems.push(`abort@${t}: receipt ${String(p.measurementStatus)}/${String(p.count)} != moved ${moved}`); }
      }
      if (moved > 0 && r.result.success && r.events.filter((e) => e.type === "ItemWithdrawn").length !== 1) problems.push(`abort@${t}: success result without exactly one ItemWithdrawn`);
      if (4 - r.chest.stock !== r.bot.count("cobblestone")) problems.push(`abort@${t}: chest and inventory disagree (rolled back or invented)`);
    }
    expect(problems).toEqual([]);
  }, 60_000);
  it("QA78 bread-zero replacement (production chain, deadline 60 ms, window 120 ms): the physical gain stays (citizen 1 / chest 3), result non-success, no ItemWithdrawn, exactly one CONFIRMED_MOVEMENT receipt with count 1", async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, carry: 0, chestStock: 4, windowMs: 120 });
    const r = await h.run("withdraw_personal", "withdrawItems", 60); await sleep(3_300);
    expect(r.success).toBe(false); expect(h.r.bot.count("cobblestone")).toBe(1); expect(h.chest.stock).toBe(3);
    const rec = h.seen.filter(isReceipt); expect(rec).toHaveLength(1); expect(P(rec[0]!).measurementStatus).toBe("CONFIRMED_MOVEMENT"); expect(P(rec[0]!).count).toBe(1);
    expect(h.seen.some((e) => e.type === "ItemWithdrawn" || e.type === "ActionCompleted")).toBe(false);
  }, 30_000);
});
