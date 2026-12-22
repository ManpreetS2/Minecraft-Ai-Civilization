/** `pnpm report [database]`: what happened in the latest run. Opens the database read-only. */
import { loadEnv } from "./env.js";
import { runReport } from "@civ/agent-core";
import { loadConfig, resolveFromRoot } from "@civ/shared";

// The report is the only output, so dotenv's banner is turned off.
process.env.DOTENV_CONFIG_QUIET = "true";
loadEnv();
const path = resolveFromRoot(process.argv[2] ?? loadConfig().DATABASE_PATH);
try {
  process.stdout.write(runReport(path));
} catch (error) {
  const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
  console.error(`Cannot read a run from ${path} (${reason}); check the database path.`);
  process.exitCode = 1;
}
