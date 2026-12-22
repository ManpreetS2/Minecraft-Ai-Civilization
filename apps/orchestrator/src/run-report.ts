/** `pnpm report [database]`: what happened in the latest run. Opens the database read-only. */
import { loadEnv } from "./env.js";
import { runReport } from "@civ/agent-core";
import { loadConfig, resolveFromRoot } from "@civ/shared";

loadEnv();
process.stdout.write(runReport(resolveFromRoot(process.argv[2] ?? loadConfig().DATABASE_PATH)));
