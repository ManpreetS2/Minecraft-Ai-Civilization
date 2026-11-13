#!/usr/bin/env node
/**
 * Lightweight, fail-closed offline provider readiness preflight check.
 * Strictly offline: never makes network requests or initiates provider sessions.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createInMemoryCitizenSessionStore,
  formatProviderPreflightReport,
  validateProviderReadinessPreflight,
  type CitizenAssignment,
  type PaidRequestApproval,
  type ProviderPreflightOptions,
  PAID_RUN_APPROVAL_ENV,
} from "../packages/cognition/src/routing/index.js";

const DEFAULT_PREFLIGHT_ASSIGNMENTS: readonly CitizenAssignment[] = [
  {
    citizenId: "gpt-a",
    citizenName: "GPT_A",
    family: "gpt",
    model: "gpt-4o-mini",
    credential: { env: "KEY_GPT_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
  {
    citizenId: "claude-a",
    citizenName: "Claude_A",
    family: "claude",
    model: "claude-haiku-5-5",
    credential: { env: "KEY_CLAUDE_A" },
    timeoutMs: 15_000,
    maxInputTokens: 16_000,
    maxOutputTokens: 256,
    maxRetries: 1,
  },
];

function printHelp(): void {
  console.log(`
Provider Readiness Offline Preflight CLI

Usage:
  pnpm exec tsx scripts/provider-preflight.ts [options]

Options:
  --config <path>   Path to custom JSON file specifying preflight options
  --fake-live       Run dry-run readiness check with synthetic non-secret test fixtures
  --json            Output machine-readable JSON report
  --help            Show this help message

Exit codes:
  0: Configuration is complete, valid, and authorized for trial
  1: Configuration is unapproved (safe default) or blocked by validation errors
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

  // Check for unknown arguments
  const recognizedArgs = new Set(["--json", "--fake-live", "--config", "--help", "-h"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--config") {
      i++; // skip next arg (the path)
      continue;
    }
    if (!recognizedArgs.has(arg)) {
      console.error(`Error: unrecognized option '${arg}'`);
      console.error("Run 'pnpm provider:preflight --help' for usage.");
      process.exitCode = 2;
      return;
    }
  }

  const jsonOutput = args.includes("--json");
  const fakeLive = args.includes("--fake-live");
  const configIdx = args.indexOf("--config");

  let opts: ProviderPreflightOptions;

  if (configIdx !== -1) {
    const configPath = args[configIdx + 1];
    if (!configPath) {
      console.error("Error: --config requires a file path");
      process.exitCode = 2;
      return;
    }
    try {
      opts = JSON.parse(readFileSync(resolve(configPath), "utf8")) as ProviderPreflightOptions;
    } catch (err) {
      console.error(`Error: failed to read config file: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
      return;
    }
  } else if (fakeLive) {
    // Synthetic non-secret test fixtures for dry-run verification
    const testRunId = "fake-preflight-run-001";
    const testApproval: PaidRequestApproval = {
      ownerApprovalReference: "TEST-OWNER-APPROVAL-REF",
      runId: testRunId,
      maxRequests: 20,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };
    opts = {
      runId: testRunId,
      assignments: DEFAULT_PREFLIGHT_ASSIGNMENTS,
      approval: testApproval,
      env: {
        [PAID_RUN_APPROVAL_ENV]: testRunId,
        KEY_GPT_A: "sk-proj-synthetic-non-secret-preflight-key-for-test",
        KEY_CLAUDE_A: "sk-ant-api03-synthetic-non-secret-preflight-key-for-test",
      },
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
      maxConcurrency: 2,
      sessionStore: createInMemoryCitizenSessionStore(),
    };
  } else {
    // Default safe execution: no approval, default assignments
    opts = {
      runId: "preflight-default-run",
      assignments: DEFAULT_PREFLIGHT_ASSIGNMENTS,
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
      maxConcurrency: 2,
      sessionStore: createInMemoryCitizenSessionStore(),
    };
  }

  const report = validateProviderReadinessPreflight(opts);

  if (fakeLive) {
    // Fake-live must never look like an authorized paid-trial READY gate.
    // Keep machine-readable offline markers and force a non-ready verdict/exit.
    (report as { ready: boolean }).ready = false;
    (report as { verdict: string }).verdict = "NOT_READY";
    (report as { syntheticFixtures: boolean }).syntheticFixtures = true;
    (report as { mode: string }).mode = "offline-simulated";
    (report as { dryRun: boolean }).dryRun = true;
    const problems = Array.isArray((report as { problems?: string[] }).problems)
      ? (report as { problems: string[] }).problems
      : [];
    problems.push(
      "--fake-live uses synthetic fixtures only; it cannot authorize real paid network dispatch",
    );
    (report as { problems: string[] }).problems = problems;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatProviderPreflightReport(report));
  }

  process.exitCode = report.ready ? 0 : 1;
}

main().catch((err) => {
  console.error("Fatal preflight error:", err);
  process.exitCode = 2;
});
