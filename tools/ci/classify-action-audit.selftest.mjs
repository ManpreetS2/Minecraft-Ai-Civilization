#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "aa-selftest-"));
const report = join(dir, "report.json");
const adjudication = join(dir, "adj.json");

// Drift: same title, wrong failure body must block.
writeFileSync(
  report,
  JSON.stringify({
    numTotalTests: 77,
    numPassedTests: 76,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    success: false,
    testResults: [
      {
        status: "failed",
        assertionResults: [
          {
            fullName:
              "coverage table matches the source every mutating call site in production code is in the table, with the same count",
            status: "failed",
            failureMessages: ["totally new regression message"],
          },
        ],
      },
    ],
  }),
);

const drift = spawnSync("node", ["tools/ci/classify-action-audit.mjs", report, adjudication], {
  stdio: "pipe",
});
if (drift.status === 0) {
  console.error("expected classifier to reject signature drift");
  process.exit(1);
}

writeFileSync(
  report,
  JSON.stringify({
    numTotalTests: 10,
    numPassedTests: 10,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: [],
  }),
);
const incomplete = spawnSync("node", ["tools/ci/classify-action-audit.mjs", report, adjudication], { stdio: "pipe" });
if (incomplete.status === 0) {
  console.error("expected classifier to reject incomplete suite count");
  process.exit(1);
}

console.log("classify-action-audit selftest ok");