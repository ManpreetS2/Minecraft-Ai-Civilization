#!/usr/bin/env node
/**
 * Executable Two-Citizen Offline Rehearsal Runner (Mission 3).
 * Exercises real provider-registry, agent-manager, session persistence, and accounting
 * with simulated HTTP wire transports. Never accesses network or paid APIs.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runTwoCitizenOfflineRehearsal,
  type RehearsalReceipt,
} from "../experiments/gate-a-provider-readiness/src/rehearsal-runner.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function printHelp(): void {
  console.log(`
Two-Citizen Offline Rehearsal CLI

Usage:
  pnpm exec tsx scripts/provider-rehearsal.ts [options]

Options:
  --json            Output machine-readable JSON receipts to stdout
  --out <path>      Custom path to write JSON receipts (default: experiments/gate-a-provider-readiness/reports/rehearsal-receipts.json)
  --help            Show this help message

Exit codes:
  0: All rehearsal phases PASSED
  1: One or more rehearsal phases FAILED
  2: Command-line or argument error
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exitCode = 0;
    return;
  }

  // Validate args
  const recognizedArgs = new Set(["--json", "--out", "--help", "-h"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out") {
      i++;
      continue;
    }
    if (!recognizedArgs.has(arg)) {
      console.error(`Error: unrecognized option '${arg}'`);
      process.exitCode = 2;
      return;
    }
  }

  const jsonOutput = args.includes("--json");
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 && args[outIdx + 1]
    ? resolve(args[outIdx + 1]!)
    : resolve(__dirname, "../experiments/gate-a-provider-readiness/reports/rehearsal-receipts.json");

  if (!jsonOutput) {
    console.log("==================================================================");
    console.log(" Two-Citizen Offline Integration Rehearsal (Mission 3)");
    console.log(" Execution Mode: OFFLINE SIMULATION ONLY (Zero Live Inference)");
    console.log("==================================================================\n");
  }

  const receipt: RehearsalReceipt = await runTwoCitizenOfflineRehearsal();

  // Write receipt to disk
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(receipt, null, 2), "utf8");
  } catch (err) {
    console.error(`Warning: Failed to write receipts file to ${outPath}:`, err);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(`> Notice: ${receipt.disclaimer}\n`);
    console.log(`Rehearsal ID: ${receipt.rehearsalId}`);
    console.log(`Timestamp:    ${receipt.timestamp}`);
    console.log(`Verdict:      ${receipt.status}\n`);
    console.log("--- Rehearsal Phases ---");

    for (const phase of receipt.phases) {
      const badge = phase.status === "PASS" ? "[PASS]" : "[FAIL]";
      console.log(` ${badge} Phase ${phase.phase} (${phase.id}): ${phase.name}`);
      console.log(`        Details: ${phase.details}`);
    }

    console.log("\n--- Summary ---");
    console.log(` Total Phases:  ${receipt.summary.totalPhases}`);
    console.log(` Passed:        ${receipt.summary.passed}`);
    console.log(` Failed:        ${receipt.summary.failed}`);
    console.log(` Receipts File: ${outPath}`);
    console.log("==================================================================");
  }

  process.exitCode = receipt.status === "PASS" ? 0 : 1;
}

main().catch((err) => {
  console.error("Fatal rehearsal error:", err);
  process.exitCode = 2;
});
