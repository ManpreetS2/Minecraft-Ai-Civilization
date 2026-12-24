import { loadEnv } from "./env.js";
import { PAID_RUN_APPROVAL_ENV } from "@civ/cognition";
import { AgentManager } from "@civ/agent-core";
import { loadConfig, resolveFromRoot } from "@civ/shared";
import { startDashboardServer } from "./http-server.js";
import { holdPaidRun, paidGateFor, paidRefusalNotice } from "./paid-gate.js";
import { ensurePaper } from "./paper.js";
import { run } from "./run.js";

async function main(): Promise<void> {
  // Read before .env is loaded: the operator approves paid requests in their own console.
  const approval = process.env[PAID_RUN_APPROVAL_ENV];
  loadEnv();
  const config = loadConfig();
  const paidGate = paidGateFor(config, approval);
  holdPaidRun(paidGate, resolveFromRoot("data/locks"));
  await run({
    config,
    proc: process,
    logger: console,
    ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
    createManager: (config) => {
      const manager = new AgentManager(config, undefined, { paidGate });
      // After the manager has restored what earlier launches of this run used.
      const notice = paidRefusalNotice(config, paidGate);
      if (notice) console.warn(notice);
      return manager;
    },
    startDashboard: startDashboardServer,
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
