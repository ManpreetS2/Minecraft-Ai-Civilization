import { existsSync, readFileSync } from "node:fs";
import { PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { resolveFromRoot } from "@civ/shared";
import { loadEnv } from "../env.js";
import { startDashboardServer } from "../http-server.js";
import { ensurePaper } from "../paper.js";
import { parseDemoConfig } from "./config.js";
import { placeCitizens } from "./place.js";
import { runDemo } from "./run-demo.js";

async function main(): Promise<void> {
  // Before .env is loaded, so an approval saved in a file cannot approve later launches.
  const paidApproval = process.env[PAID_RUN_APPROVAL_ENV];
  loadEnv();
  const args = process.argv.slice(2);
  const place = args[0] === "--place";
  const path = resolveFromRoot(args[place ? 1 : 0] ?? "demo/demo.json");
  if (!existsSync(path)) {
    throw new Error(`No demo file at ${path}. Copy demo/demo.example.json to demo/demo.json.`);
  }
  const demo = parseDemoConfig(readFileSync(path, "utf8"));
  if (place) {
    await placeCitizens({ demo, env: process.env, proc: process, logger: console });
    return;
  }
  await runDemo({
    demo,
    env: process.env,
    paidApproval,
    dataDir: resolveFromRoot("data/demo"),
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
