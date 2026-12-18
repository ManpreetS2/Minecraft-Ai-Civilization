import { loadEnv } from "./env.js";
import { AgentManager } from "@civ/agent-core";
import { loadConfig } from "@civ/shared";
import { startDashboardServer } from "./http-server.js";
import { ensurePaper } from "./paper.js";
import { run } from "./run.js";

async function main(): Promise<void> {
  loadEnv();
  await run({
    config: loadConfig(),
    proc: process,
    logger: console,
    ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
    createManager: (config) => new AgentManager(config),
    startDashboard: startDashboardServer,
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
