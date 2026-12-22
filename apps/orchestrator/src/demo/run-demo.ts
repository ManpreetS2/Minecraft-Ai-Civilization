import type { AgentManager } from "@civ/agent-core";
import type { AppConfig } from "@civ/shared";
import type { DashboardHandle } from "../http-server.js";
import type { PaperHandle, PaperHooks } from "../paper.js";
import { run, type Logger } from "../run.js";
import type { ProcessLike } from "../signals.js";
import { prepareDemo, type PrepareOptions } from "./prepare.js";

export type DemoDeps = PrepareOptions & {
  proc: ProcessLike;
  logger: Logger;
  ensurePaper(config: AppConfig, hooks: PaperHooks): Promise<PaperHandle>;
  startDashboard(manager: AgentManager, host: string, port: number): Promise<DashboardHandle>;
};

export async function runDemo(deps: DemoDeps): Promise<void> {
  const { logger, demo } = deps;
  const prepared = prepareDemo(deps);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // What each citizen cost, printed however the run stops.
  const report = (): void =>
    logger.log(`Model accounting: ${JSON.stringify(prepared.registry.accounting())}`);
  const stop = prepared.manager.stop.bind(prepared.manager);
  prepared.manager.stop = async () => {
    clearTimeout(timer);
    try {
      await stop();
    } finally {
      report();
      prepared.release();
    }
  };

  await run({
    config: prepared.config,
    proc: deps.proc,
    logger,
    ensurePaper: deps.ensurePaper,
    createManager: () => prepared.manager,
    startDashboard: deps.startDashboard,
    startCommand: "start-demo.bat",
    cognitionLabel: demo.citizens.map((c) => `${c.citizenName}=${c.model}`).join(", "),
    onReady: (shutdown) => {
      const remainingMs = prepared.beginClock();
      logger.log(`Run '${demo.runId}' stops in ${(remainingMs / 60_000).toFixed(1)} minutes.`);
      timer = setTimeout(() => void shutdown("run length reached"), remainingMs);
    },
  });
}
