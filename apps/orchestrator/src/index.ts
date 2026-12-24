import { loadEnv } from "./env.js";
import { AgentManager } from "@civ/agent-core";
import { loadConfig } from "@civ/shared";
import { startDashboardServer } from "./http-server.js";
import { assertUsableKey, paidGateForSimStart, paidRefusalNotice } from "./paid-gate.js";
import { ensurePaper } from "./paper.js";
import { run } from "./run.js";

async function main(): Promise<void> {
  loadEnv();
  const config = loadConfig();
  // Before anything is started.
  assertUsableKey(config);
  const paidGate = paidGateForSimStart();
  await run({
    config,
    proc: process,
    logger: console,
    ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
    createManager: (config) => {
      const notice = paidRefusalNotice(config);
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
