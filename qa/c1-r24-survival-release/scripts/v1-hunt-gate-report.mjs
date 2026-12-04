#!/usr/bin/env node
/**
 * V1 hunt gate reporter — independent hunt22 unchanged; owner DEFERRED for PROD.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const vitest = join(root, "node_modules/vitest/vitest.mjs");

const r = spawnSync(
  process.execPath,
  [vitest, "run", "--config", "qa/c1-r22-food/vitest.config.ts", "qa/c1-r22-food/test/hunt22.test.ts"],
  { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0" } },
);

const out = `${r.stdout}\n${r.stderr}`;
const hunt8Pass = /✓[^\n]*HUNT-8/.test(out);
const prod1Fail = /×[^\n]*HUNT-PROD-1|FAIL[^\n]*HUNT-PROD-1/.test(out);
const prod2Fail = /×[^\n]*HUNT-PROD-2|FAIL[^\n]*HUNT-PROD-2/.test(out);

console.log("=== V1 hunt gate (owner deferral 2026-12-03) ===\n");
console.log(`HUNT-8 (mandatory): ${hunt8Pass ? "PASS" : "FAIL — BLOCKER"}`);
console.log("HUNT-PROD-1: DEFERRED / NOT IMPLEMENTED (owner exclusion; never PASS)");
console.log(`  observed: ${prod1Fail ? "FAIL (expected)" : "see vitest log"}`);
console.log("HUNT-PROD-2: DEFERRED / NOT IMPLEMENTED (owner exclusion; never PASS)");
console.log(`  observed: ${prod2Fail ? "FAIL (expected)" : "see vitest log"}`);
console.log("HUNT-7: HISTORICAL RED (unchanged independent characterization)\n");

if (!hunt8Pass) {
  console.error("V1 hunt gate BLOCKED: HUNT-8 must pass.");
  process.exit(1);
}
console.log("V1 mandatory hunt gate: OK");
process.exit(0);