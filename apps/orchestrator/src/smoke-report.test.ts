import { describe, expect, it } from "vitest";
import { smokeReport } from "./smoke-report.js";

const log = (...rows: Array<[number, string, unknown]>) =>
  rows.map(([t, kind, data]) => JSON.stringify({ t, kind, data })).join("\n");

const step = (t: number, label: string, ms: number, error?: [string, string]) =>
  [
    t,
    "step",
    { label, ms, success: !error, ...(error ? { code: error[0], error: error[1] } : {}) },
  ] as [number, string, unknown];

describe("smoke report", () => {
  it("counts blocks, groups failures by reason and totals time per step", () => {
    const report = smokeReport(
      log(
        step(2, "gather_wood#1", 4_000),
        step(8, "gather_wood#2", 6_000, ["STUCK", "stuck heading to 23 79 12"]),
        step(9, "buildShelter#1", 500, ["STUCK", "stuck heading to 25 80 -3"]),
        step(10, "buildShelter#2", 1_500),
        [11, "event", { type: "CitizenBodyDied" }],
        [12, "threat_interrupt", {}],
        [90, "result", { built: false }],
        [91, "verify_blocks", { expected: 46, match: 30, torchStandIn: 1 }],
      ),
    );
    expect(report).toContain("Outcome: **shelter not finished**");
    expect(report).toContain("Blocks placed: **31 of 46**, 1 of them a plank");
    expect(report).toContain("Time: 1.5 minutes. Steps: 4. Deaths: 1. Threat interrupts: 1.");
    expect(report).toContain("| gather_wood | 2 | 1 | 10.0 | 6.0 |");
    expect(report).toContain("| buildShelter | 2 | 1 | 2.0 | 1.5 |");
    expect(report).toContain("| 2 | 8 | STUCK | stuck heading to N N N |");
  });

  it("says so when the run was cut off, without inventing a block count", () => {
    const report = smokeReport(`${log(step(3, "observe", 20))}\n{"t":4,"kind":"st`);
    expect(report).toContain("Outcome: **run cut off (no result line)**");
    expect(report).toContain("Blocks placed: **not verified**");
    expect(report).toContain("1 log line(s) could not be read.");
    expect(report).toContain("None.");
  });

  it("reports a crash, a failed setup and only the ten most common reasons", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      step(i, `buildShelter#${i}`, 1, [`CODE_${String.fromCharCode(65 + i)}`, "x"]),
    );
    const report = smokeReport(
      log(...many, [20, "SETUP_FAILED", {}], [21, "fatal", { error: "Error: boom | pipe" }]),
    );
    expect(report).toContain("Outcome: **crashed: Error: boom / pipe**");
    expect(report).toContain("**Setup failed:**");
    expect(report).toContain("2 rarer reason(s) not shown.");
  });

  it("reports only the last run when the log was appended to", () => {
    const report = smokeReport(
      log(
        [1, "paper_ready", {}],
        [2, "fatal", { error: "Error: first run" }],
        [0, "paper_ready", {}],
        step(3, "observe", 20),
        [4, "result", { built: true }],
        [5, "verify_blocks", { origin: null }],
      ),
    );
    expect(report).toContain("Outcome: **shelter finished**");
    expect(report).toContain("Steps: 1.");
    expect(report).toContain("no shelter site was recorded");
  });

  it("shows every step's result, names an unplanned death and counts the evidence", () => {
    const report = smokeReport(
      log(
        [5, "diag", { line: "[diag craft] item=oak_planks requested=1 before=0 t600=4" }],
        [6, "diag", { line: "[diag craft] item=oak_door requested=1 before=0 t600=3" }],
        [7, "diag", { line: "[diag craft stuck] window=inventory grid=[] cursor=oak_planksx2" }],
        [
          8,
          "diag",
          { line: "[diag path 1/10] cells=16 first=6.5,84,6.5 last=21.5,79,4.5 goal=25,80,6" },
        ],
        [
          9,
          "diag",
          { line: "[diag path 2/10] cells=16 first=6.5,84,6.5 last=21.5,83,4.5 goal=25,84,6" },
        ],
        [20, "smoke_step", { step: "6 combat", status: "failed", detail: "a citizen died" }],
        [21, "death", { citizen: "citizen_atlas", planned: false, cause: "zombie" }],
        [30, "death", { citizen: "citizen_bravo", planned: true, cause: "kill" }],
        [40, "result", { built: true }],
      ),
    );
    expect(report).toContain("**FAILED: unplanned deaths: 1.** citizen_atlas at 21 s (zombie)");
    expect(report).not.toContain("citizen_bravo");
    expect(report).toContain("| 6 combat | failed | a citizen died |");
    expect(report).toContain("#114: 1 hand crafts (20 wanted), 1 with items left behind");
    expect(report).toContain("#115: 2 far trips, 1 of them at least 4 blocks down (10 wanted)");
  });

  it("handles an empty log", () => {
    expect(smokeReport("")).toContain("Time: unknown. Steps: 0.");
  });
});
