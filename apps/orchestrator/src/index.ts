import { loadEnv } from "./env.js";
import { PAID_RUN_APPROVAL_ENV } from "@civ/cognition";
import { AgentManager } from "@civ/agent-core";
import { loadConfig } from "@civ/shared";
import { startDashboardServer } from "./http-server.js";
import { paidGateFor, paidRefusalNotice } from "./paid-gate.js";
import { ensurePaper } from "./paper.js";
import { run } from "./run.js";

async function main(): Promise<void> {
  // Read before .env is loaded: the operator approves paid requests in their own console.
  const approval = process.env[PAID_RUN_APPROVAL_ENV];
  loadEnv();
  await run({
    config: loadConfig(),
    proc: process,
    logger: console,
    ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
    createManager: (config) => {
      const paidGate = paidGateFor(config, approval);
      const notice = paidRefusalNotice(config, paidGate);
      if (notice) console.warn(notice);
      return new AgentManager(config, undefined, { paidGate });
    },
    startDashboard: startDashboardServer,
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
