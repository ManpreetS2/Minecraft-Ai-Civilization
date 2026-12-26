import type { AgentManager } from "@civ/agent-core";
import { checkLocalModel, loadLocalModel } from "@civ/cognition/routing";
import type { AppConfig } from "@civ/shared";
import type { DashboardHandle } from "../http-server.js";
import type { PaperHandle, PaperHooks } from "../paper.js";
import { run, type Logger } from "../run.js";
import type { ProcessLike } from "../signals.js";
import { adviceFor } from "./advice.js";
import { rosterFor } from "./config.js";
import { prepareDemo, type PrepareOptions } from "./prepare.js";

export type DemoDeps = PrepareOptions & {
  proc: ProcessLike;
  logger: Logger;
  ensurePaper(config: AppConfig, hooks: PaperHooks): Promise<PaperHandle>;
  startDashboard(manager: AgentManager, host: string, port: number): Promise<DashboardHandle>;
};

export async function runDemo(deps: DemoDeps): Promise<void> {
  const { logger, demo } = deps;
  if (demo.local) {
    await checkLocalModel(demo.local);
    logger.log(`Free local run: ${demo.local.model} on this PC. No paid provider is set up.`);
    logger.log("Loading the model. This can take a few minutes the first time.");
    await loadLocalModel(demo.local);
  }
  const prepared = prepareDemo(deps);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // What each citizen cost, printed however the run stops.
  const report = (): void =>
    logger.log(`Model accounting: ${JSON.stringify(prepared.registry.accounting())}`);
  const stop = prepared.manager.stop.bind(prepared.manager);
  // A refused or failed model request leaves a citizen idle, so the console says why: once per reason,
  // and again if it comes back after a real decision. Amounts that change do not make a new reason; an HTTP status does.
  const told = new Map<string, string>();
  prepared.manager.events.on(({ type, citizenId, payload }) => {
    if (!citizenId) return;
    if (type === "LLMDecisionMade") told.delete(citizenId);
    if (type !== "LLMSkipped") return;
    const why = String(payload.error);
    const reason = why.replace(/(?<!HTTP )\b\d[\d.,]*/g, "#");
    if (told.get(citizenId) === reason) return;
    told.set(citizenId, reason);
    const name = rosterFor(demo).find((c) => c.citizenId === citizenId)?.citizenName ?? citizenId;
    logger.log(`${name} got no decision from its model: ${why}`);
    const advice = demo.local ? undefined : adviceFor(why);
    if (advice) logger.log(`What to do: ${advice}`);
  });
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
    startCommand: "the same command",
    cognitionLabel: rosterFor(demo)
      .map((c) => `${c.citizenName}=${c.model}`)
      .join(", "),
    onReady: (shutdown) => {
      const remainingMs = prepared.beginClock();
      logger.log(`Run '${demo.runId}' stops in ${(remainingMs / 60_000).toFixed(1)} minutes.`);
      timer = setTimeout(() => void shutdown("run length reached"), remainingMs);
    },
  });
}
