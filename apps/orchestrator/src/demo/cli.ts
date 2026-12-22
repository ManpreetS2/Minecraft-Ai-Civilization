import { existsSync, readFileSync } from "node:fs";
import { PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { resolveFromRoot } from "@civ/shared";
import { loadEnv } from "../env.js";
import { startDashboardServer } from "../http-server.js";
import { ensurePaper } from "../paper.js";
import { liveClaudeTransportFactory } from "./claude-transport.js";
import { parseDemoConfig } from "./config.js";
import { runDemo } from "./run-demo.js";

async function main(): Promise<void> {
  // Before .env is loaded, so an approval saved in a file cannot approve later launches.
  const paidApproval = process.env[PAID_RUN_APPROVAL_ENV];
  loadEnv();
  const path = resolveFromRoot(process.argv[2] ?? "demo/demo.json");
  if (!existsSync(path)) {
    throw new Error(`No demo file at ${path}. Copy demo/demo.example.json to demo/demo.json.`);
  }
  await runDemo({
    demo: parseDemoConfig(readFileSync(path, "utf8")),
    env: process.env,
    paidApproval,
    dataDir: resolveFromRoot("data/demo"),
    claudeTransportFor: liveClaudeTransportFactory(),
    proc: process,
    logger: console,
    ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
    startDashboard: startDashboardServer,
  });
}

void main().catch((error: unknown) => {
  console.error(`Demo not started:\n${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
