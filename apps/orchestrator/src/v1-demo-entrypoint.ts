/**
 * Explicit V1 demo roster entrypoint (Mac offline composition only).
 *
 * Runs a validated 1 / 2 / 4 citizen offline composition. Does not start Paper, open
 * paid transports, or bypass assertLiveRuntimeLaunchAllowed.
 *
 * Usage:
 *   pnpm --filter @civ/orchestrator v1:demo -- --mode one_citizen
 *   pnpm --filter @civ/orchestrator v1:demo -- --mode one_v_one --execution offline_simulation
 *   pnpm --filter @civ/orchestrator v1:demo -- --mode two_v_two --execution future_live_trial
 */
import { assertLiveRuntimeLaunchAllowed } from "@civ/agent-core";
import {
  composeV1DemoRoster,
  formatV1DemoComposition,
  isV1ExecutionKind,
  isV1TrialMode,
  type V1ExecutionKind,
  type V1TrialMode,
} from "@civ/shared";

function usage(): never {
  console.error(`Usage: v1:demo --mode <one_citizen|one_v_one|two_v_two> [--execution <offline_simulation|future_live_trial>]

Refuses:
  --live / launch-guard override flags
  implicit five-citizen fallback
  incomplete or contradictory rosters
`);
  process.exit(2);
}

function parseArgs(argv: string[]): {
  mode: V1TrialMode;
  executionKind: V1ExecutionKind;
  forbidden: Record<string, unknown>;
} {
  const forbidden: Record<string, unknown> = {};
  let mode: string | undefined;
  let executionKind: string = "offline_simulation";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") continue; // pnpm forwards a bare "--" separator
    if (arg === "--mode") {
      mode = argv[++i];
      continue;
    }
    if (arg === "--execution") {
      executionKind = argv[++i] ?? "";
      continue;
    }
    if (arg === "--live" || arg === "--allow-live-launch") {
      forbidden.ALLOW_LIVE_LAUNCH = true;
      continue;
    }
    if (arg === "--bypass-launch-guard") {
      forbidden.bypassLaunchGuard = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") usage();
    console.error(`Unknown argument: ${arg}`);
    usage();
  }

  if (!mode || !isV1TrialMode(mode)) {
    console.error(`Missing or invalid --mode (got ${String(mode)})`);
    usage();
  }
  if (!isV1ExecutionKind(executionKind)) {
    console.error(`Invalid --execution (got ${executionKind})`);
    usage();
  }
  return { mode, executionKind, forbidden };
}

async function main(): Promise<void> {
  const { mode, executionKind, forbidden } = parseArgs(process.argv.slice(2));

  const composed = composeV1DemoRoster({
    mode,
    executionKind,
    forbiddenLaunchOverrides: forbidden,
    configuredSimCitizenCount: process.env.SIM_CITIZEN_COUNT === undefined ? undefined : Number(process.env.SIM_CITIZEN_COUNT),
  });
  if (!composed.ok) {
    console.error("V1 demo roster refused:");
    for (const error of composed.errors) console.error(`  - ${error}`);
    process.exit(1);
  }

  console.log(formatV1DemoComposition(composed.composition));
  console.log("");

  if (executionKind === "future_live_trial") {
    // Display-only path still cannot start Paper: prove the launch guard is not overridable.
    try {
      assertLiveRuntimeLaunchAllowed();
      console.error("UNEXPECTED: launch guard did not refuse future_live_trial");
      process.exit(1);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`Launch guard intact (future live trial not started): ${message}`);
    }
  } else {
    const { runV1OfflineDemo } = await import("./v1-offline-demo.js");
    console.log(JSON.stringify(await runV1OfflineDemo(composed.composition), null, 2));
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
