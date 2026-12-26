import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { resolveFromRoot } from "@civ/shared";
import { loadEnv } from "../env.js";
import { startDashboardServer } from "../http-server.js";
import { ensurePaper } from "../paper.js";
import { parseDemoConfig } from "./config.js";
import { copyConsoleTo, secretsIn } from "./console-log.js";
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
    const example = path.replace(/\.json$/, ".example.json");
    throw new Error(
      `No demo file at ${path}. ` +
        (example !== path && existsSync(example)
          ? `Copy ${example} to that name.`
          : "Copy demo/demo.example.json to demo/demo.json."),
    );
  }
  const demo = parseDemoConfig(readFileSync(path, "utf8"));
  if (place) {
    await placeCitizens({ demo, env: process.env, proc: process, logger: console });
    return;
  }
  const env = { ...process.env };
  // For scripts/solo-run.sh. A key in process.env would be inherited by every child process, also tsx's own compiler.
  if (args[1] === "--key-stdin") {
    const [only, ...others] = demo.citizens;
    if (!only || others.length > 0) throw new Error("--key-stdin is for a demo with one citizen.");
    env[only.credential.env] = readFileSync(0, "utf8");
  }
  const dataDir = resolveFromRoot("data/demo");
  // Never closed here: the lines printed while stopping matter too, and the exit closes the file.
  copyConsoleTo({
    path: join(dataDir, demo.runId, "console.log"),
    secrets: secretsIn(
      env,
      demo.citizens.map((c) => c.credential.env),
    ),
  });
  await runDemo({
    demo,
    env,
    paidApproval,
    dataDir,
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
