import type { AgentManagerHooks } from "@civ/agent-core";
import { MinecraftBody } from "@civ/minecraft-adapter";
import { loadConfig } from "@civ/shared";
import type { Logger } from "../run.js";
import { EXIT_FAILURE, installShutdownHandlers, type ProcessLike } from "../signals.js";
import { rosterFor, type DemoConfig } from "./config.js";

export type PlaceOptions = {
  demo: DemoConfig;
  env: Record<string, string | undefined>;
  proc: ProcessLike;
  logger: Logger;
  bodyFactory?: AgentManagerHooks["bodyFactory"];
};

/**
 * Connects the citizens and does nothing else, so the operator can move and clear them from the
 * Paper console. No planner, no models, no database: they stand where they are put until Ctrl+C.
 */
export async function placeCitizens(options: PlaceOptions): Promise<void> {
  const { demo, logger } = options;
  const config = loadConfig(options.env);
  const create = options.bodyFactory ?? ((bodyOptions) => new MinecraftBody(bodyOptions));
  const bodies: MinecraftBody[] = [];
  const handle = installShutdownHandlers({
    proc: options.proc,
    log: (message) => logger.log(message),
    stop: async () => {
      for (const body of bodies) await body.disconnect("placement-stop");
    },
  });
  try {
    for (const citizen of rosterFor(demo)) {
      if (handle.isShuttingDown()) return;
      const body = create({
        username: citizen.citizenName,
        citizenId: citizen.citizenId,
        config,
        allowRespawn: true,
      });
      bodies.push(body);
      const result = await body.connect();
      if (!result.success) {
        throw new Error(`${citizen.citizenName} did not spawn: ${result.error}`);
      }
    }
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    await handle.shutdown("placement failure", EXIT_FAILURE);
    return;
  }
  logger.log(
    `Placement mode: all ${bodies.length} citizens are connected and idle. No model is called.`,
  );
  logger.log("Type the console commands from docs/DEMO-RUNBOOK.md, then press Ctrl+C.");
}
