#!/usr/bin/env node
/**
 * Executable Four-Citizen (2v2) Offline Rehearsal CLI (Mission 4).
 * Exercises 2 GPT-family + 2 Claude-family citizens simultaneously across real
 * orchestration, routing, session persistence, and budget accounting with simulated transports.
 * Never accesses network or paid APIs.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runFourCitizenOfflineRehearsal,
} from "../experiments/gate-a-provider-readiness/src/rehearsal-2v2-runner.js";
import type { RehearsalReceipt } from "../experiments/gate-a-provider-readiness/src/rehearsal-runner.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function printHelp(): void {
  console.log(`
Four-Citizen (2v2) Offline Rehearsal CLI

Usage:
  pnpm exec tsx scripts/provider-2v2-rehearsal.ts [options]

Options:
  --json              Output machine-readable JSON receipts to stdout
  --out <path>        Custom path to write JSON receipts
  --update-tracked    Explicitly write to experiments/gate-a-provider-readiness/reports/rehearsal-2v2-receipts.json
  --help              Show this help message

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

  const recognizedArgs = new Set(["--json", "--out", "--update-tracked", "--help", "-h"]);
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
  const updateTracked = args.includes("--update-tracked");
  const outPath = outIdx !== -1 && args[outIdx + 1]
    ? resolve(args[outIdx + 1]!)
    : updateTracked
      ? resolve(__dirname, "../experiments/gate-a-provider-readiness/reports/rehearsal-2v2-receipts.json")
      : null;

  if (!jsonOutput) {
    console.log("==================================================================");
    console.log(" Four-Citizen (2v2) Offline Integration Rehearsal (Mission 4)");
    console.log(" Execution Mode: OFFLINE SIMULATION ONLY (Zero Live Inference)");
    console.log(" Roster: 2 GPT (gpt-a, gpt-b) vs 2 Claude (claude-a, claude-b)");
    console.log("==================================================================\n");
  }

  const receipt: RehearsalReceipt = await runFourCitizenOfflineRehearsal();

  if (outPath) {
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(receipt, null, 2), "utf8");
    } catch (err) {
      console.error(`Warning: Failed to write receipts file to ${outPath}:`, err);
    }
  }

  if (jsonOutput) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(`> Notice: ${receipt.disclaimer}\n`);
    console.log(`Rehearsal ID: ${receipt.rehearsalId}`);
    console.log(`Source SHA:   ${receipt.sourceSha} (${receipt.provenance}${receipt.dirty ? " [dirty]" : ""})`);
    console.log(`Timestamp:    ${receipt.timestamp}`);
    console.log(`Verdict:      ${receipt.status}\n`);
    console.log("--- 2v2 Rehearsal Phases ---");

    for (const phase of receipt.phases) {
      const badge = phase.status === "PASS" ? "[PASS]" : "[FAIL]";
      console.log(` ${badge} Phase ${phase.phase} (${phase.id}): ${phase.name}`);
      console.log(`        Details: ${phase.details}`);
    }

    console.log("\n--- Summary ---");
    console.log(` Total Phases:               ${receipt.summary.totalPhases}`);
    console.log(` Passed:                     ${receipt.summary.passed}`);
    console.log(` Failed:                     ${receipt.summary.failed}`);
    console.log(` Actual Paid Requests Sent:  ${receipt.summary.actualPaidRequestsSent}`);
    console.log(` Actual Paid Spend:          $${receipt.summary.actualPaidSpendUsd.toFixed(5)}`);
    console.log(` Simulated Requests Run:     ${receipt.summary.simulatedRequestsExecuted}`);
    console.log(` Receipts File:              ${outPath ?? "(none; pass --out <path> or --update-tracked to persist)"}`);
    console.log("==================================================================");
  }

  process.exitCode = receipt.status === "PASS" ? 0 : 1;
}

main().catch((err) => {
  console.error("Fatal 2v2 rehearsal error:", err);
  process.exitCode = 2;
});
