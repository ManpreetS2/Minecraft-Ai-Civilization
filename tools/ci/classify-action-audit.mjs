#!/usr/bin/env node
/**
 * Fail-closed action-audit adjudication (Antigravity owns repairs).
 * - Exact test counts and identities only — no broad regex exemptions.
 * - Historical reds must match BOTH title and failure substring or they block.
 * - Any failure ⇒ gate UNRESOLVED (exit 1) until the modern suite is reviewed green.
 */
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

const EXPECTED_TESTS = 77;
const REPORT_MTIME_MAX_MS = 30 * 60_000;

/** fullName → required failure substring (from qa/c1-r24/ADJUDICATIONS.md, frozen signatures). */
const HISTORICAL_SIGNATURES = new Map([
  [
    "coverage table matches the source every mutating call site in production code is in the table, with the same count",
    "Expected",
  ],
  [
    "AUD-H1 huntAnimal never checks the signal characterisation: attacks continue until the skill's own deadline",
    "attacks",
  ],
  [
    "successful actions and late resolutions smelts when the furnace is not cancelled",
    "success",
  ],
  [
    "successful actions and late resolutions reports the ingot when cancellation arrives after takeOutput has already moved it",
    "success",
  ],
  [
    "successful actions and late resolutions hunts successfully when the animal is removed by the attack",
    "success",
  ],
  [
    "facts about the audited tree smeltItem checks the signal before taking furnace output",
    "smelting cancelled before taking output",
  ],
]);

const reportPath = resolve(process.argv[2] ?? "artifacts/v1/action-audit.json");
const outPath = resolve(process.argv[3] ?? dirname(reportPath) + "/action-audit-adjudication.json");

function fail(adjudication, code = 1) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(adjudication, null, 2));
  console.error(JSON.stringify(adjudication, null, 2));
  process.exit(code);
}

let stat;
try {
  stat = statSync(reportPath);
} catch {
  fail({ ok: false, gate: "UNRESOLVED", reason: "missing_report", reportPath });
}

if (Date.now() - stat.mtimeMs > REPORT_MTIME_MAX_MS) {
  fail({ ok: false, gate: "UNRESOLVED", reason: "stale_report", reportPath, ageMs: Date.now() - stat.mtimeMs });
}

let raw;
try {
  raw = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (err) {
  fail({ ok: false, gate: "UNRESOLVED", reason: "invalid_json", error: String(err), reportPath });
}

const failures = [];
for (const file of raw.testResults ?? []) {
  if (file.status === "failed" && (file.assertionResults ?? []).length === 0) {
    fail({
      ok: false,
      gate: "UNRESOLVED",
      reason: "collection_failure",
      file: file.name,
      message: file.message,
    });
  }
  for (const assertion of file.assertionResults ?? []) {
    if (assertion.status !== "failed") continue;
    const message = (assertion.failureMessages ?? []).join("\n");
    const expected = HISTORICAL_SIGNATURES.get(assertion.fullName);
    const classification = expected
      ? message.includes(expected)
        ? "HISTORICAL_ADJUDICATED"
        : "SIGNATURE_DRIFT_BLOCKER"
      : "UNEXPECTED_FAILURE";
    failures.push({
      name: assertion.fullName,
      classification,
      expectedSubstring: expected,
    });
  }
}

const incomplete =
  raw.numTotalTests !== EXPECTED_TESTS ||
  raw.numPendingTests > 0 ||
  raw.numTodoTests > 0 ||
  raw.success === false;

const unexpected = failures.filter((f) => f.classification !== "HISTORICAL_ADJUDICATED");
const adjudication = {
  ok: false,
  gate: "UNRESOLVED",
  owner: "Antigravity (modern action-audit repairs)",
  expectedTests: EXPECTED_TESTS,
  numTotalTests: raw.numTotalTests,
  numPassedTests: raw.numPassedTests,
  numFailedTests: raw.numFailedTests,
  incomplete,
  failures,
  historical: failures.filter((f) => f.classification === "HISTORICAL_ADJUDICATED").length,
  unexpected: unexpected.length,
  signatureDrift: failures.filter((f) => f.classification === "SIGNATURE_DRIFT_BLOCKER").length,
  reportPath,
  reportMtimeMs: stat.mtimeMs,
  note: "Gate stays UNRESOLVED while any action-audit test fails; no broad hunting exemptions.",
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(adjudication, null, 2));
console.log(JSON.stringify(adjudication, null, 2));

if (incomplete || unexpected.length > 0) {
  process.exit(1);
}
// Known historical reds only — still unresolved for release, but not a signature drift emergency.
if (failures.length > 0) process.exit(1);
if (raw.numFailedTests !== 0) process.exit(1);
process.exit(0);