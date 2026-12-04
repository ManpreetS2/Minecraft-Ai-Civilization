import { afterEach, describe, expect, it, vi } from "vitest";
import { fail, ok, type BodyObservation } from "@civ/shared";
import { planCitizen, type LastOutcome, type PlannedTask } from "../../../packages/agent-core/src/planner.js";
import { lastOutcomeFrom, loadCitizenLastOutcome, persistCitizenLastOutcome } from "../../../packages/agent-core/src/task-recovery.js";
import { FURNACE_AT, newStore, obs, settlementWith, note as mk } from "./harness.js";

/** Round 22 backoff extras, driven by the real planner and the real lastOutcomeFrom / persist / load path. */
const note = mk("B22");
afterEach(() => vi.useRealTimers());
type Churn = "none" | "fuel" | "raw" | "both";
function simulate(o: { code: string; ticks?: number; churn?: Churn; restartEveryTick?: boolean }) {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-21T00:00:00Z")); const store = newStore(); let last: LastOutcome | undefined; let planks = 0; let beef = 1; let failures = 0; const seq: string[] = [];
  for (let i = 0; i < (o.ticks ?? 24); i += 1) {
    const inventory: BodyObservation["inventory"] = [{ name: "beef", count: beef }, { name: "coal", count: 1 }, ...(planks ? [{ name: "oak_planks", count: planks }] : [])];
    const p: PlannedTask = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 10, inventory }), settlement: settlementWith([FURNACE_AT]), assignedNeeds: [], lastOutcome: last }); seq.push(p.action);
    let result; if (p.action === "smeltItem") { failures += 1; result = fail(o.code as never, `stub ${o.code}`, 5, true); } else { result = ok({}, 5); if (o.churn === "fuel" || o.churn === "both") planks += 1; if (o.churn === "raw" || o.churn === "both") beef += 1; }
    last = lastOutcomeFrom(p, result, last);
    if (o.restartEveryTick) { persistCitizenLastOutcome(store, "citizen_atlas", last); last = loadCitizenLastOutcome(store, "citizen_atlas"); }
    vi.advanceTimersByTime(2_000);
  }
  return { failures, seq };
}
describe("cooking backoff, record-driven", () => {
  it("BO22-1 cook codes (CONTAINER_BUSY, ACCESS_DENIED, VERIFY_FAILED, SMELT_FAILED, WORKSTATION_UNAVAILABLE, PATH_BLOCKED) over 24 ticks, static inventory, restarting every tick: at most 3 cooks", () => {
    const bad: string[] = []; for (const code of ["CONTAINER_BUSY", "ACCESS_DENIED", "VERIFY_FAILED", "SMELT_FAILED", "WORKSTATION_UNAVAILABLE", "PATH_BLOCKED"]) { const r = simulate({ code, restartEveryTick: true }); note(`BO22-1 ${code}: ${r.failures}/24`); if (r.failures > 3) bad.push(`${code}=${r.failures}`); }
    expect(bad).toEqual([]);
  });
  it("BO22-2 inventory churn (planks / raw beef gained between ticks) against the SAME unusable furnace, with a restart each tick: at most 3 cooks in 24 ticks", () => {
    const bad: string[] = []; for (const churn of ["fuel", "raw", "both"] as const) for (const code of ["CONTAINER_BUSY", "WORKSTATION_UNAVAILABLE", "PATH_BLOCKED"]) { const r = simulate({ code, churn, restartEveryTick: true }); note(`BO22-2 ${churn}/${code}: ${r.failures}/24`); if (r.failures > 3) bad.push(`${churn}/${code}=${r.failures}`); }
    expect(bad, "combinations where unrelated inventory changes re-armed the cook against the same furnace").toEqual([]);
  });
  it("BO22-3 a CHANGED furnace (a different authorized furnace becomes available) may be tried immediately while another is backed off", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-21T00:00:00Z")); let last: LastOutcome | undefined; const inv = [{ name: "beef", count: 1 }, { name: "coal", count: 1 }];
    for (let i = 0; i < 4; i += 1) { const p = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 10, inventory: inv }), settlement: settlementWith([FURNACE_AT]), assignedNeeds: [], lastOutcome: last }); last = lastOutcomeFrom(p, p.action === "smeltItem" ? fail("PATH_BLOCKED", "x", 1, true) : ok({}, 1), last); }
    const second = { x: 9, y: 64, z: 9 }; const p = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 10, inventory: inv }), settlement: settlementWith([FURNACE_AT, second]), assignedNeeds: [], lastOutcome: last });
    note(`BO22-3 next=${p.action} target=${JSON.stringify(p.target)}`); expect(p.action).toBe("smeltItem"); expect(p.target).toEqual(second);
  });
});
