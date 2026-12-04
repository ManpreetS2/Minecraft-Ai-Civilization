import { afterEach, describe, expect, it, vi } from "vitest";
import { fail, ok, type BodyObservation } from "@civ/shared";
import { planCitizen, type LastOutcome, type PlannedTask } from "../../../packages/agent-core/src/planner.js";
import { lastOutcomeFrom } from "../../../packages/agent-core/src/task-recovery.js";
import { FURNACE_AT, obs, settlementWith } from "../../c1-r22-food/test/harness.js";
import { note } from "./harness.js";

/** Phase 3 readiness: properties R21/R22 do not already cover. Real planner and real lastOutcomeFrom; fake clock. */
afterEach(() => vi.useRealTimers());
const SECOND = { x: 9, y: 64, z: 9 };
function sim() {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-03T00:00:00Z"));
  let last: LastOutcome | undefined; let planks = 0;
  return {
    step(furnaces: Array<typeof FURNACE_AT>, cookSucceeds: (t: PlannedTask) => boolean, churn = false, seconds = 2) {
      const inventory: BodyObservation["inventory"] = [{ name: "beef", count: 1 }, { name: "coal", count: 1 }, ...(planks ? [{ name: "oak_planks", count: planks }] : [])];
      const p = planCitizen({ citizenId: "citizen_atlas", observation: obs({ food: 10, inventory }), settlement: settlementWith(furnaces), assignedNeeds: [], lastOutcome: last });
      const good = p.action === "smeltItem" && cookSucceeds(p);
      last = lastOutcomeFrom(p, p.action === "smeltItem" && !good ? fail("PATH_BLOCKED", "x", 1, true) : ok({}, 1), last);
      if (churn && p.action !== "smeltItem") planks += 1;
      vi.advanceTimersByTime(seconds * 1000);
      return p;
    },
  };
}
const at = (p: PlannedTask) => (p.action === "smeltItem" ? JSON.stringify(p.target) : "-");

describe("CK24 cooking repair acceptance", () => {
  it("CK-1 a successful cook clears that furnace's failure history", () => {
    const s = sim(); const never = () => false;
    for (let i = 0; i < 6; i++) s.step([FURNACE_AT], never);
    expect(s.step([FURNACE_AT], never).action, "setup: backed off").not.toBe("smeltItem");
    vi.advanceTimersByTime(61_000);
    expect(s.step([FURNACE_AT], () => true).action, "retried after expiry, and succeeds").toBe("smeltItem");
    const next = [s.step([FURNACE_AT], never), s.step([FURNACE_AT], never)].map((p) => p.action);
    note(`CK-1 after success: ${next.join(",")}`); expect(next).toEqual(["smeltItem", "smeltItem"]);
  });
  it("CK-2 two unusable furnaces under inventory churn: each is tried at least once and at most 3 times in 24 ticks", () => {
    const s = sim(); const tries: Record<string, number> = {};
    for (let i = 0; i < 24; i++) { const k = at(s.step([FURNACE_AT, SECOND], () => false, true)); if (k !== "-") tries[k] = (tries[k] ?? 0) + 1; }
    note(`CK-2 ${JSON.stringify(tries)}`); expect(Object.keys(tries)).toHaveLength(2); for (const n of Object.values(tries)) expect(n).toBeLessThanOrEqual(3);
  });
  it("CK-3 anti-disable: under churn over 6 simulated minutes the furnace is still retried after expiry, but boundedly", () => {
    const s = sim(); let n = 0; let late = 0;
    for (let i = 0; i < 36; i++) if (s.step([FURNACE_AT], () => false, true, 10).action === "smeltItem") { n += 1; if (i >= 18) late += 1; }
    note(`CK-3 cooks=${n} in second half=${late}`); expect(late, "cooking was suppressed forever").toBeGreaterThanOrEqual(1); expect(n).toBeLessThanOrEqual(10);
  });
  it("CK-4 a backed-off furnace does not suppress a working second furnace: a real cook is selected and succeeds under churn", () => {
    const s = sim(); const works = (p: PlannedTask) => JSON.stringify(p.target) === JSON.stringify(SECOND);
    for (let i = 0; i < 6; i++) s.step([FURNACE_AT], () => false, true);
    const seq: string[] = []; for (let i = 0; i < 4; i++) seq.push(at(s.step([FURNACE_AT, SECOND], works, true)));
    note(`CK-4 ${seq.join(" ")}`); expect(seq).toContain(JSON.stringify(SECOND));
  });
});
