// QA Round 10: a subscriber exception after a confirmed physical transfer must not be able to cause ANOTHER physical attempt through the shared retry helper, and must not be retryable.
// Distinct from Codex's subscriber-receipts.test.ts (which checks the flag and the record counts): this drives the real retry() wrapper and counts window clicks (physical attempts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus, retry } from "../../../packages/shared/src/index.js";
import { withdrawItem, depositItem } from "../../../packages/skills/src/inventory-service.js";
import { installInstantNavigation, offlineBody, skillContext, sleep } from "../../v103/support/offline-body.js";
import { installSlowChest } from "../../v103/support/slow-world.js";

let restore: () => void;
beforeEach(() => { restore = installInstantNavigation(); });
afterEach(() => restore());
const P = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>;

function setup(dir: "withdraw" | "deposit", o: { neverMoves?: boolean } = {}) {
  const body = offlineBody(); const bot = body.fake; bot.blocks.set("4,64,4", { name: "chest" });
  if (dir === "deposit") bot.give("cobblestone", 8);
  const chest = installSlowChest(bot, { item: "cobblestone", type: 4, stock: dir === "withdraw" ? 8 : 0, withdrawMs: 5, depositMs: 5 });
  if (o.neverMoves) { const open = (bot as any).openContainer; (bot as any).openContainer = async (...a: unknown[]) => { const w = await open(...a); return { ...w, withdraw: async () => { (bot as any)._client.write("window_click"); chest.windowClicks.push(Date.now()); await sleep(5); }, deposit: async () => { (bot as any)._client.write("window_click"); chest.windowClicks.push(Date.now()); await sleep(5); } }; }; }
  const bus = new EventBus(); const seen: Array<{ type: string; payload?: unknown }> = [];
  bus.on((e) => { seen.push({ type: e.type, payload: e.payload }); });
  const ctx = { ...skillContext(body, { timeoutMs: 5_000 }), events: bus } as never;
  const call = () => (dir === "withdraw" ? withdrawItem(ctx, "cobblestone", 2, { x: 4, y: 64, z: 4 }) : depositItem(ctx, "cobblestone", 2, { x: 4, y: 64, z: 4 }));
  return { bot, chest, bus, seen, call };
}

for (const dir of ["withdraw", "deposit"] as const) describe(`${dir}`, () => {
  const type = dir === "withdraw" ? "ItemWithdrawn" : "ItemDeposited";
  it("control: with no subscriber fault, one call is one click, one terminal event and success", async () => {
    const x = setup(dir); const r = await retry(x.call, 3, 0); await sleep(50);
    expect(r.success).toBe(true); expect(x.chest.windowClicks).toHaveLength(1); expect(x.seen.filter((e) => e.type === type)).toHaveLength(1);
  });
  it("a subscriber that throws on the terminal event: retry(3) makes exactly ONE physical attempt, the failure is non-retryable, exactly one record (no pending receipt for the same transferId), conserved", async () => {
    const x = setup(dir); x.bus.on((e) => { if (e.type === type) throw new Error("subscriber failed after the physical transfer"); });
    const r = await retry(x.call, 3, 0); await sleep(50);
    expect(r.success).toBe(false); if (!r.success) expect(r.retryable).toBe(false);
    expect(x.chest.windowClicks, "a second click would be a second physical attempt").toHaveLength(1);
    expect(x.seen.filter((e) => e.type === type)).toHaveLength(1); expect(x.seen.filter((e) => e.type === "SystemIncident")).toHaveLength(0);
    expect(x.bot.count("cobblestone") + x.chest.stock).toBe(dir === "withdraw" ? 8 : 8);
  });
  it("a subscriber that throws on EVERY event type cannot create a second attempt either", async () => {
    const x = setup(dir); x.bus.on(() => { throw new Error("subscriber failed on everything"); });
    const r = await retry(x.call, 3, 0); await sleep(50); expect(r.success).toBe(false); expect(x.chest.windowClicks.length).toBeLessThanOrEqual(1);
  });
  it("UNKNOWN/uncertain movement stays honest and retryable: when nothing moves, each retry is a separate attempt with its own ZERO_OBSERVED receipt (never a success, never one shared id)", async () => {
    const x = setup(dir, { neverMoves: true }); const r = await retry(x.call, 2, 0); await sleep(50);
    expect(r.success).toBe(false); if (!r.success) expect(r.retryable).toBe(true);
    const rec = x.seen.filter((e) => e.type === "SystemIncident" && P(e).kind === "AbandonedTransferObservation"); expect(rec.length).toBe(x.chest.windowClicks.length);
    expect(new Set(rec.map((e) => P(e).transferId)).size).toBe(rec.length); for (const e of rec) { expect(P(e).count).toBeNull(); expect(["ZERO_OBSERVED", "UNKNOWN"]).toContain(P(e).measurementStatus); }
    expect(x.seen.some((e) => e.type === type)).toBe(false);
  });
});
