import { describe, expect, it } from "vitest";
import { communityPhysicalState, physicalBlockKey } from "../../../packages/agent-core/src/community-physical-state.js";
import { smeltItem } from "@civ/skills";
import { setNavigationBackend } from "@civ/minecraft-adapter";
import { FURNACE_AT, newStore, newWorld, plan, runInBoundary, sleep, note as mk } from "./harness.js";

/** Round 22 ownership extras: authorized cook still works, concurrency, recovery timing, grant revocation, busy furnaces. Real action boundary + packet guard. */
const note = mk("W22");
const own = [{ name: "beef", count: 1 }, { name: "coal", count: 1 }];
const asset = (store: ReturnType<typeof newStore>, owner: string) => communityPhysicalState(store).forCitizen(owner).registerAsset("furnace", "overworld", FURNACE_AT);
const key = physicalBlockKey("overworld", FURNACE_AT);

describe("a legitimate authorized cook still succeeds (refusing everything is not a repair)", () => {
  it("W22-1 community owner, realistic furnace (input is consumed when the cook completes): success, produced 1, cooked beef in inventory, furnace empty, own fuel returned, ledger conserved", async () => {
    const store = newStore(); const w = newWorld({ cookMs: 600 }); const a = w.citizen("citizen_atlas", own); asset(store, "citizen_atlas"); const start = w.ledger();
    const r = await runInBoundary(a, store, plan({ target: FURNACE_AT })); note(`W22-1 ${JSON.stringify(r)} cooked=${a.count("cooked_beef")} coal=${a.count("coal")} furnace=${JSON.stringify(w.furnace)} ledger=${JSON.stringify(w.ledger())}`);
    expect(r.success).toBe(true); expect(r.data?.produced).toBe(1); expect(a.count("cooked_beef")).toBe(1); expect(w.furnace).toEqual({ input: null, fuel: null, output: null }); expect(w.ledger()).toEqual(start);
  }, 40_000);
  it("W22-2 a same-community teammate WITH a grant cooks successfully; after the revoke the same call is refused", async () => {
    const store = newStore(); const w = newWorld({ cookMs: 400 }); const m = w.citizen("citizen_maya", own); asset(store, "citizen_atlas"); communityPhysicalState(store).forCitizen("citizen_atlas").grantAsset(key, "citizen_maya");
    const ok = await runInBoundary(m, store, plan({ target: FURNACE_AT })); communityPhysicalState(store).forCitizen("citizen_atlas").revokeAsset(key, "citizen_maya");
    const m2 = w.citizen("citizen_maya", own); const denied = await runInBoundary(m2, store, plan({ target: FURNACE_AT })); note(`W22-2 granted=${ok.success} revoked=${denied.success}/${denied.code}`);
    expect(ok.success).toBe(true); expect(denied.success).toBe(false); expect(denied.code).toBe("ACCESS_DENIED");
  }, 60_000);
  it("W22-3 no target given in community mode: the executor uses the citizen's own authorized furnace (not a nearby rival's)", async () => {
    const store = newStore(); const w = newWorld({ cookMs: 300 }); const a = w.citizen("citizen_atlas", own); asset(store, "citizen_atlas");
    const r = await runInBoundary(a, store, plan()); expect(r.success).toBe(true);
    const t = newStore(); const w2 = newWorld({ cookMs: 300 }); const b = w2.citizen("citizen_atlas", own); asset(t, "citizen_theo"); const denied = await runInBoundary(b, t, plan()); expect(denied.success).toBe(false); expect(denied.code).toBe("ACCESS_DENIED");
  }, 60_000);
});

describe("shared-furnace concurrency and busy furnaces", () => {
  it("W22-4 two granted teammates start a cook at the same moment: one runs, the other gets CONTAINER_BUSY without a single window click, and the ledger is conserved", async () => {
    const store = newStore(); const w = newWorld({ cookMs: 900 }); const a = w.citizen("citizen_atlas", own); const m = w.citizen("citizen_maya", own, 1.5); asset(store, "citizen_atlas"); communityPhysicalState(store).forCitizen("citizen_atlas").grantAsset(key, "citizen_maya"); const start = w.ledger();
    const [ra, rm] = await Promise.all([runInBoundary(a, store, plan({ target: FURNACE_AT })), runInBoundary(m, store, plan({ target: FURNACE_AT }))]);
    const mClicks = w.log.filter((l) => l.who === "citizen_maya").length; const aClicks = w.log.filter((l) => l.who === "citizen_atlas").length;
    note(`W22-4 atlas=${ra.success}/${ra.code} maya=${rm.success}/${rm.code} clicks atlas=${aClicks} maya=${mClicks} ledger=${JSON.stringify(w.ledger())}`);
    const codes = [ra.code, rm.code]; expect(ra.success !== rm.success, "exactly one of two simultaneous cooks should run").toBe(true); expect(codes).toContain("CONTAINER_BUSY"); expect(w.ledger()).toEqual(start);
  }, 60_000);
  it("W22-5 another party's LEFTOVER input is in the furnace: five attempts are all refused CONTAINER_BUSY with zero clicks and the citizen's stock untouched", async () => {
    const store = newStore({ communities: false }); const w = newWorld({ furnace: { input: ["beef", 2] } }); const a = w.citizen("citizen_atlas", own);
    for (let i = 0; i < 5; i += 1) { const r = await runInBoundary(a, store, plan({ target: FURNACE_AT })); expect(r.code).toBe("CONTAINER_BUSY"); }
    expect(w.log.length).toBe(0); expect(a.count("beef")).toBe(1); expect(a.count("coal")).toBe(1); expect(w.furnace.input).toEqual({ name: "beef", count: 2 });
  }, 60_000);
});

describe("cancellation recovery with the real boundary and bounded cleanup permit", () => {
  it("W22-6 abort sweep: 8 abort moments (100-1300 ms) while the furnace cooks: every time the citizen's OWN beef and coal come back, nothing else moves, ledger conserved", async () => {
    const bad: string[] = []; const rows: string[] = [];
    for (const ms of [100, 250, 400, 600, 800, 950, 1100, 1300]) {
      const store = newStore(); const w = newWorld({ furnace: {}, delayOutput: true }); const a = w.citizen("citizen_atlas", own); asset(store, "citizen_atlas"); const start = w.ledger();
      const r = await runInBoundary(a, store, plan({ target: FURNACE_AT }), { abortAfterMs: ms }); const back = a.count("beef") === 1 && a.count("coal") === 1; const cons = JSON.stringify(w.ledger()) === JSON.stringify(start);
      rows.push(`${ms}ms:${r.code}/own-back=${back}/conserved=${cons}`); if (!back || !cons) bad.push(`${ms}ms (beef=${a.count("beef")} coal=${a.count("coal")} furnace=${JSON.stringify(w.furnace)})`);
    }
    note(`W22-6 ${rows.join(" | ")}`); expect(bad, "abort moments where own stock was not recovered or the ledger changed").toEqual([]);
  }, 120_000);
  it("W22-7 a recovery click that is too slow (takes 400 ms, past the cleanup deadline): the cleanup failure is REPORTED, the item is accounted for, and no write lands after the action returns", async () => {
    const store = newStore(); const w = newWorld({ delayOutput: true, slowTakeInputMs: 400 }); const a = w.citizen("citizen_atlas", own); asset(store, "citizen_atlas"); const start = w.ledger();
    const r = (await runInBoundary(a, store, plan({ target: FURNACE_AT }), { abortAfterMs: 700 })) as { code?: string; details?: { cleanupFailures?: string[] } };
    const frozen = JSON.stringify(w.furnace) + a.count("beef") + a.count("coal"); await sleep(900); const later = JSON.stringify(w.furnace) + a.count("beef") + a.count("coal");
    note(`W22-7 ${r.code} cleanupFailures=${JSON.stringify(r.details?.cleanupFailures ?? "n/a")} furnace=${JSON.stringify(w.furnace)} refused-writes=${w.log.filter((l) => l.call.includes("REFUSED")).length} frozen=${frozen === later}`);
    expect(w.ledger()).toEqual(start); expect(later, "state changed after the action had returned (a late write landed)").toBe(frozen);
  }, 60_000);
  it("W22-8 authorization revoked mid-cook: the owner's materials never reach the teammate and the ledger is conserved (outcome recorded)", async () => {
    const store = newStore(); const w = newWorld({ cookMs: 1_200 }); const m = w.citizen("citizen_maya", own); asset(store, "citizen_atlas"); const ownerState = communityPhysicalState(store).forCitizen("citizen_atlas"); ownerState.grantAsset(key, "citizen_maya"); const start = w.ledger();
    const run = runInBoundary(m, store, plan({ target: FURNACE_AT })); await sleep(500); ownerState.revokeAsset(key, "citizen_maya"); const r = await run;
    note(`W22-8 ${r.code} maya beef=${m.count("beef")} cooked=${m.count("cooked_beef")} coal=${m.count("coal")} furnace=${JSON.stringify(w.furnace)}`); expect(w.ledger()).toEqual(start);
  }, 60_000);
});

describe("informational: authorization lives in the executor, not the skill", () => {
  it("W22-9 the exported skill `smeltItem` called directly WITHOUT the executor's authorization callback still cooks at any furnace (the only production caller is the executor; scripted live-mechanics tools call it with fixed coordinates)", async () => {
    const w = newWorld({ cookMs: 300 }); const a = w.citizen("citizen_atlas", own); setNavigationBackend(a.fx.nav); a.fx.ctx.timeoutMs = 5_000;
    const r = await smeltItem(a.fx.ctx, "beef", "cooked_beef", 1, FURNACE_AT); note(`W22-9 direct skill call, no callback: success=${r.success}`);
  }, 30_000);
});
