/* eslint-disable @typescript-eslint/no-explicit-any -- independent fake-adapter probes; assertions preserved */
// QA Round 7 / Mission 1: independent adversarial matrix for the #170 -> #172 -> #173 chest receipt lineage. Offline controlled chest windows only (not Paper).
// Run unchanged against #154, #170, #172, #173 (qa-indep overlay) so every result is a before/after comparison. Needs ../../v103/support (original QA103 rig).
// Named contract states: CONFIRMED_MOVEMENT / ZERO_OBSERVED / UNKNOWN. "Silently discarded" = the physical transfer happens and NO terminal event and NO receipt records it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installInstantNavigation, sleep } from "../../v103/support/offline-body.js";
import { homeRig } from "../../v103/support/home.js";

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());

type Seen = { type: string; payload?: unknown };
const P = (e: Seen) => (e.payload ?? {}) as Record<string, unknown>;
const receipts = (h: { seen: Seen[] }) => h.seen.filter((e) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation");
const terminal = (h: { seen: Seen[] }) => h.seen.filter((e) => e.type === "ItemWithdrawn" || e.type === "ItemDeposited");

interface Knobs {
  dir: "withdraw" | "deposit"; lagMs?: number; neverMoves?: boolean; rejectAfterClick?: boolean; closeThrows?: boolean; viewsThrowAfterClick?: boolean; inventoryThrowsAfterClick?: boolean;
  confirmMs?: number;
}
/** A chest whose container+inventory sync lags the confirmed click. `moved` is what physically happens in the (controlled) world, whatever the harness observed. */
function build(k: Knobs) {
  const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: k.dir === "withdraw" ? 4 : 0, carry: k.dir === "deposit" ? 4 : 0, windowMs: 20 });
  const st = { stock: k.dir === "withdraw" ? 4 : 0, clicked: false, moved: false, applying: false }; const bot = h.r.bot as any;
  const apply = (count: number) => { if (k.neverMoves) return; st.moved = true; st.applying = true; try { if (k.dir === "withdraw") { st.stock -= count; bot.give("cobblestone", count); } else { st.stock += count; const s = bot.slots.find((i: any) => i?.name === "cobblestone"); if (s) s.count -= count; } } finally { st.applying = false; } };
  const origCount = bot.count.bind(bot);
  if (k.inventoryThrowsAfterClick) { const real = bot.inventory.slots; Object.defineProperty(bot.inventory, "slots", { get() { if (st.clicked && !st.applying) throw new Error("inventory view unavailable"); return real; } }); }
  bot.openContainer = async () => ({
    containerItems: () => { if (k.viewsThrowAfterClick && st.clicked) throw new Error("container view unavailable"); return st.stock > 0 || k.dir === "deposit" ? [{ name: "cobblestone", count: st.stock, type: 4 }] : []; },
    withdraw: async (_t: number, _m: null, count: number) => { bot._client.write("window_click"); st.clicked = true; await sleep(k.confirmMs ?? 60); if (k.rejectAfterClick) { setTimeout(() => apply(count), k.lagMs ?? 100); throw new Error("window closed (disconnect)"); } if (k.lagMs) setTimeout(() => apply(count), k.lagMs); else apply(count); },
    deposit: async (_t: number, _m: null, count: number) => { bot._client.write("window_click"); st.clicked = true; await sleep(k.confirmMs ?? 60); if (k.rejectAfterClick) { setTimeout(() => apply(count), k.lagMs ?? 100); throw new Error("window closed (disconnect)"); } if (k.lagMs) setTimeout(() => apply(count), k.lagMs); else apply(count); },
    close() { if (k.closeThrows && st.clicked) throw new Error("close failed: connection lost"); },
  });
  const task = `${k.dir}_personal`; const action = k.dir === "withdraw" ? "withdrawItems" : "depositItems";
  return { h, st, bot, aborted: (afterMs = 35) => h.runAborted(task, action, afterMs, "cobblestone", 1), plain: (deadline = 20_000) => h.run(task, action, deadline, "cobblestone", 1),
    total: 4, held: () => origCount("cobblestone") };
}
const DIRS = ["withdraw", "deposit"] as const;

describe("delayed container/inventory synchronization, abandoned at confirmation", () => {
  for (const dir of DIRS) for (const lag of [60, 150, 1000, 2000]) {
    it(`${dir} lag ${lag} ms: exactly one pending receipt, CONFIRMED_MOVEMENT with the real count (withdraw 1, deposit all 4 carried), no terminal success, conservation`, async () => {
      const x = build({ dir, lagMs: lag || undefined }); const r = await x.aborted(); await sleep(lag + 400);
      expect(r.success).toBe(false); expect(receipts(x.h)).toHaveLength(1);
      const p = P(receipts(x.h)[0]!); expect(p.measurementStatus).toBe("CONFIRMED_MOVEMENT"); expect(p.count).toBe(dir === "deposit" ? 4 : 1); expect(p.reconciliation).toBe("PENDING"); expect(p.authoritativeStorageUpdated).toBe(false);
      expect(terminal(x.h)).toEqual([]); expect(x.h.seen.some((e) => e.type === "ActionCompleted")).toBe(false);
      expect(x.held() + x.st.stock).toBe(4);
    }, 30_000);
  }
  for (const dir of DIRS) it(`${dir} lag 3200 ms (beyond the 2500 ms bounded wait): the late movement is NOT confirmed; the receipt is ZERO_OBSERVED or UNKNOWN with count null (never numeric 0, never confirmed), and still exactly one`, async () => {
    const x = build({ dir, lagMs: 3200 }); const r = await x.aborted(); await sleep(4_000);
    expect(r.success).toBe(false); expect(receipts(x.h)).toHaveLength(1); const p = P(receipts(x.h)[0]!);
    expect(["ZERO_OBSERVED", "UNKNOWN"]).toContain(p.measurementStatus); expect(p.count).toBeNull(); expect(p.reconciliation).toBe("PENDING");
    expect(x.st.moved).toBe(true); expect(x.held() + x.st.stock).toBe(4); expect(terminal(x.h)).toEqual([]);
  }, 30_000);
});

describe("resolved operation that moved nothing / stale or missing views", () => {
  for (const dir of DIRS) {
    it(`${dir} abandoned, nothing ever moves: ZERO_OBSERVED with count null (never CONFIRMED_ZERO, never a success)`, async () => {
      const x = build({ dir, neverMoves: true }); await x.aborted(); await sleep(3_200);
      expect(receipts(x.h), "the receipt arrives after the bounded 2.5 s observation").toHaveLength(1);
      expect(receipts(x.h).length).toBeLessThanOrEqual(1); for (const e of receipts(x.h)) { expect(P(e).measurementStatus).toBe("ZERO_OBSERVED"); expect(P(e).count).toBeNull(); }
      expect(terminal(x.h)).toEqual([]); expect(x.held() + x.st.stock).toBe(4);
    }, 30_000);
    it(`${dir} not abandoned, nothing ever moves: a failure, no terminal success and no invented receipt`, async () => {
      const x = build({ dir, neverMoves: true }); const r = await x.plain(); await sleep(200);
      expect(r.success).toBe(false); expect(terminal(x.h)).toEqual([]); expect(x.h.seen.some((e) => e.type === "ActionCompleted")).toBe(false);
    }, 30_000);
    it(`${dir} abandoned, container view unavailable after the click: UNKNOWN with null counts and a null (not zero) container measurement; exactly one receipt`, async () => {
      const x = build({ dir, viewsThrowAfterClick: true, lagMs: 100 }); await x.aborted(); await sleep(500);
      expect(receipts(x.h)).toHaveLength(1); const p = P(receipts(x.h)[0]!); expect(p.measurementStatus).toBe("UNKNOWN"); expect(p.count).toBeNull(); expect(p.containerAfter).toBeNull(); expect(p.contents).toBeNull();
    }, 30_000);
    it(`${dir} abandoned, inventory view unavailable after the click: UNKNOWN, citizenAfter null, exactly one receipt, nothing thrown to the caller`, async () => {
      const x = build({ dir, inventoryThrowsAfterClick: true, lagMs: 100 }); const r = await x.aborted(); await sleep(500);
      expect(r.success).toBe(false); expect(receipts(x.h)).toHaveLength(1); const p = P(receipts(x.h)[0]!); expect(p.measurementStatus).toBe("UNKNOWN"); expect(p.citizenAfter).toBeNull(); expect(p.count).toBeNull();
    }, 30_000);
  }
});

describe("movement the harness could not observe must not be silently discarded", () => {
  for (const dir of DIRS) {
    it(`${dir} not abandoned, sync lag 3200 ms (beyond the bounded wait): the transfer later happens; SOMETHING must record it (terminal event or receipt)`, async () => {
      const x = build({ dir, lagMs: 3200 }); const r = await x.plain(); await sleep(4_000);
      expect(x.st.moved).toBe(true); expect(x.held() + x.st.stock).toBe(4);
      expect(terminal(x.h).length + receipts(x.h).length, `result=${r.success ? "success" : "failure"}: late movement unrecorded`).toBeGreaterThanOrEqual(1);
    }, 30_000);
    it(`${dir} the chest window rejects AFTER the click was sent (disconnect-like) and the server applies it anyway: a receipt (UNKNOWN or CONFIRMED) must exist`, async () => {
      const x = build({ dir, rejectAfterClick: true, lagMs: 100 }); const r = await x.aborted(); await sleep(600);
      expect(r.success).toBe(false); expect(x.st.moved).toBe(true);
      expect(receipts(x.h).length, "click sent, window rejected, movement happened: no receipt").toBeGreaterThanOrEqual(1);
    }, 30_000);
    it(`${dir} not abandoned, inventory view unavailable right after the click (the bounded wait is cut short) and the movement lands 100 ms later: it must still be recorded`, async () => {
      const x = build({ dir, inventoryThrowsAfterClick: true, lagMs: 100 }); const r = await x.plain(); await sleep(600);
      expect(x.st.moved).toBe(true);
      expect(terminal(x.h).length + receipts(x.h).length, `result=${r.success ? "success" : "failure"}: movement unrecorded`).toBeGreaterThanOrEqual(1);
    }, 30_000);
    it(`${dir} the same rejection without any abort (plain failure): the movement must still be recorded somewhere`, async () => {
      const x = build({ dir, rejectAfterClick: true, lagMs: 100 }); const r = await x.plain(); await sleep(600);
      expect(r.success).toBe(false); expect(x.st.moved).toBe(true);
      expect(terminal(x.h).length + receipts(x.h).length, "click sent, window rejected, movement happened: unrecorded").toBeGreaterThanOrEqual(1);
    }, 30_000);
    it(`${dir} chest.close() throws after a COMPLETED movement (connection lost while closing): the movement must still be recorded`, async () => {
      const x = build({ dir, closeThrows: true }); const r = await x.plain(); await sleep(300);
      expect(x.st.moved).toBe(true);
      expect(terminal(x.h).length + receipts(x.h).length, `result=${r.success ? "success" : "failure"}: completed movement unrecorded after close() threw`).toBeGreaterThanOrEqual(1);
    }, 30_000);
    it(`${dir} abandoned and chest.close() throws: the receipt is retained, still exactly one`, async () => {
      const x = build({ dir, closeThrows: true, lagMs: 100 }); await x.aborted(); await sleep(500);
      expect(receipts(x.h)).toHaveLength(1); expect(terminal(x.h)).toEqual([]);
    }, 30_000);
  }
});

describe("exactly one receipt and no false success across cancellation timings", () => {
  for (const dir of DIRS) it(`${dir}: abort at 1, 10, 25, 35, 60, 200 ms after the start: never more than one receipt, never a terminal success after an unsuccessful result, conservation always`, async () => {
    const bad: string[] = [];
    for (const t of [1, 10, 25, 35, 60, 200]) {
      const x = build({ dir, lagMs: 60 }); const r = await x.aborted(t); await sleep(700);
      if (receipts(x.h).length > 1) bad.push(`t=${t}: ${receipts(x.h).length} receipts`);
      if (!r.success && terminal(x.h).length > 0) bad.push(`t=${t}: unsuccessful result but terminal success`);
      if (r.success && terminal(x.h).length !== 1) bad.push(`t=${t}: success with ${terminal(x.h).length} terminal events`);
      if (x.held() + x.st.stock !== 4) bad.push(`t=${t}: conservation`);
      if (x.st.moved && !r.success && receipts(x.h).length === 0 && !(t <= 10)) bad.push(`t=${t}: movement with no receipt`);
    }
    expect(bad).toEqual([]);
  }, 60_000);
});
