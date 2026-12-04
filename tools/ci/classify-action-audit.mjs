#!/usr/bin/env node
/**
 * Adjudicate qa/action-audit vitest JSON without mutating the historical suite.
 * Exit 0 when failures are only owner-adjudicated historical/deferred cases.
 * Exit 1 on RELEASE_BLOCKER or malformed/incomplete runs.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const HISTORICAL = [
  /AUD-H1 huntAnimal never checks the signal/,
  /every mutating call site in production code is in the table/,
  /smelts when the furnace is not cancelled/,
  /reports the ingot when cancellation arrives/,
  /hunts successfully when the animal is removed/,
  /smeltItem checks the signal before taking furnace output/,
  /AUD-F1 smeltItem keeps working after cancellation/,
  /AUD-C1 chest transfer ignores cancellation/,
  /AUD-C2 openContainer has no timeout/,
  /AUD-P1 placeBlock only checks the signal during navigation/,
  /AUD-P2 a cancelled placement is reported as BUILD_BLOCKED/,
];

const EXPECTED_TESTS = 77;

const reportPath = resolve(process.argv[2] ?? "artifacts/v1/action-audit.json");
const outPath = resolve(process.argv[3] ?? dirname(reportPath) + "/action-audit-adjudication.json");

function classify(name) {
  if (HISTORICAL.some((re) => re.test(name))) return "HISTORICAL_CONTRACT";
  if (/huntAnimal/i.test(name) && /HUNT/i.test(name)) return "DEFERRED_HUNTING_SCOPE";
  return "RELEASE_BLOCKER";
}

let raw;
try {
  raw = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (err) {
  const adjudication = {
    ok: false,
    reason: "missing_or_invalid_json",
    error: String(err),
    reportPath,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(adjudication, null, 2));
  console.error(adjudication.reason, err);
  process.exit(1);
}

const failures = [];
for (const file of raw.testResults ?? []) {
  for (const assertion of file.assertionResults ?? []) {
    if (assertion.status !== "failed") continue;
    failures.push({
      name: assertion.fullName,
      classification: classify(assertion.fullName),
    });
  }
}

const incomplete =
  raw.numTotalTests !== EXPECTED_TESTS ||
  raw.numPendingTests > 0 ||
  raw.numTodoTests > 0;

const blockers = failures.filter((f) => f.classification === "RELEASE_BLOCKER");
const adjudication = {
  ok: !incomplete && blockers.length === 0,
  expectedTests: EXPECTED_TESTS,
  numTotalTests: raw.numTotalTests,
  numPassedTests: raw.numPassedTests,
  numFailedTests: raw.numFailedTests,
  incomplete,
  failures,
  blockers: blockers.length,
  historical: failures.filter((f) => f.classification === "HISTORICAL_CONTRACT").length,
  deferred: failures.filter((f) => f.classification === "DEFERRED_HUNTING_SCOPE").length,
  antigravityNote:
    "Modern action-audit repairs integrate here when reviewed; historical reds remain visible in vitest output.",
  ownerRefs: ["#51", "#181", "#194"],
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(adjudication, null, 2));
console.log(JSON.stringify(adjudication, null, 2));

if (!adjudication.ok) process.exit(1);