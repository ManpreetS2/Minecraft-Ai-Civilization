/** `pnpm demo:note <runId> "<what you did>"`: writes an intervention into that run's report, during the run or after. */
import { join } from "node:path";
import { addOperatorNote } from "@civ/agent-core";
import { resolveFromRoot } from "@civ/shared";
import { demoRunId } from "./config.js";

const [runId, ...words] = process.argv.slice(2);
const parsed = demoRunId.safeParse(runId);
if (!parsed.success || words.length === 0) {
  console.error('Usage: pnpm demo:note <runId> "what you did, to whom and why"');
  process.exitCode = 1;
} else {
  const path = join(resolveFromRoot("data/demo"), parsed.data, "civilization.sqlite");
  try {
    addOperatorNote(path, words.join(" "));
    console.log(`Noted for run '${parsed.data}'.`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Not noted for run '${parsed.data}' (${path}): ${reason}`);
    process.exitCode = 1;
  }
}
