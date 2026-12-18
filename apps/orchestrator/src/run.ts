import type { AppConfig } from "@civ/shared";
import type { DashboardHandle } from "./http-server.js";
import {
  EXIT_FAILURE,
  installShutdownHandlers,
  type ProcessLike,
  type StopResult,
} from "./signals.js";

/** The slice of AgentManager the entry point depends on. */
export interface ManagerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  shutdownReport(): { clean: boolean } | undefined;
  list(): { record: { name: string } }[];
}

export interface Logger {
  log(message: string): void;
  error(...args: unknown[]): void;
}

export interface RunDeps<M extends ManagerLike> {
  config: AppConfig;
  proc: ProcessLike;
  logger: Logger;
  ensurePaper(config: AppConfig): Promise<boolean>;
  createManager(config: AppConfig): M;
  startDashboard(manager: M, host: string, port: number): Promise<DashboardHandle>;
  /** Passed through to installShutdownHandlers (tests shorten them). */
  forceGraceMs?: number;
  stopTimeoutMs?: number;
}

export async function run<M extends ManagerLike>(deps: RunDeps<M>): Promise<void> {
  const { config, proc, logger } = deps;
  const paperUp = await deps.ensurePaper(config);
  if (!paperUp) {
    logger.error(`Paper is not reachable at ${config.MINECRAFT_HOST}:${config.MINECRAFT_PORT}`);
    logger.error("Start it with server\\start.bat, then re-run pnpm sim:start.");
    proc.exit(EXIT_FAILURE);
    return;
  }

  const manager = deps.createManager(config);
  let dashboard: DashboardHandle | undefined;

  // Installed right after construction so a signal or failure while the dashboard binds or
  // citizens connect still runs stop() (which closes the database) instead of killing the process.
  const handle = installShutdownHandlers({
    proc,
    log: (m) => logger.log(m),
    forceGraceMs: deps.forceGraceMs,
    stopTimeoutMs: deps.stopTimeoutMs,
    stop: async (): Promise<StopResult> => {
      let closeFailed = false;
      try {
        await manager.stop();
      } finally {
        try {
          await dashboard?.close();
        } catch (error) {
          closeFailed = true;
          logger.error("Dashboard close failed:", error);
        }
      }
      // A missing report means stop() never recorded an outcome: treat it as unclean.
      return { abandoned: closeFailed || !(manager.shutdownReport()?.clean ?? false) };
    },
  });

  try {
    dashboard = await deps.startDashboard(manager, config.DASHBOARD_HOST, config.DASHBOARD_PORT);
    if (handle.isShuttingDown()) {
      // Signalled while the dashboard was binding: stop() ran before it had a handle to close.
      await dashboard.close();
      return;
    }
    await manager.start();
  } catch (error) {
    logger.error("Startup failed:", error);
    try {
      await handle.shutdown("startup failure", EXIT_FAILURE);
    } catch {
      // proc.exit already ran (a fake one may throw); nothing left to do.
    }
    return;
  }
  if (handle.isShuttingDown()) return; // a signal arrived while starting; stop() owns the exit

  logger.log("");
  logger.log("Simulation ready");
  logger.log(`Minecraft server: ${config.MINECRAFT_HOST}:${config.MINECRAFT_PORT}`);
  logger.log(`Dashboard: ${dashboard.url}`);
  logger.log(
    `Citizens: ${manager
      .list()
      .map((c) => c.record.name)
      .join(", ")}`,
  );
  logger.log(
    `Cognition: ${config.LLM_ENABLED ? `${config.LLM_PROVIDER} (${config.OLLAMA_MODEL})` : "planner/heuristic only"}`,
  );
  logger.log("Human observer: join 127.0.0.1:25565 then /gamemode spectator");
  logger.log("");
}
