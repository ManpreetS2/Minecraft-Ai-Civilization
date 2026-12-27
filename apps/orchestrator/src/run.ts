import type { AppConfig } from "@civ/shared";
import { startPaperCommand } from "./commands.js";
import type { DashboardHandle } from "./http-server.js";
import { PAPER_STOP_BUDGET_MS, type PaperHandle, type PaperHooks } from "./paper.js";
import {
  EXIT_FAILURE,
  EXIT_FORCED,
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
  ensurePaper(config: AppConfig, hooks: PaperHooks): Promise<PaperHandle>;
  createManager(config: AppConfig): M;
  startDashboard(manager: M, host: string, port: number): Promise<DashboardHandle>;
  /** Passed through to installShutdownHandlers (tests shorten them). */
  forceGraceMs?: number;
  stopTimeoutMs?: number;
  /** Called once the citizens are up, with a way to stop the run cleanly. */
  onReady?(shutdown: (reason: string) => Promise<void>): void;
  /** Named in the "Paper is not reachable" hint. */
  startCommand?: string;
  cognitionLabel?: string;
}

export async function run<M extends ManagerLike>(deps: RunDeps<M>): Promise<void> {
  const { config, proc, logger } = deps;
  const started: { manager?: M } = {};
  let dashboard: DashboardHandle | undefined;
  let dashboardClosing: Promise<void> | undefined;
  // Single-flight: the stop callback and the late-bind path may both ask to close the dashboard.
  const closeDashboard = (): Promise<void> => {
    if (!dashboard) return Promise.resolve();
    dashboardClosing ??= dashboard.close();
    return dashboardClosing;
  };

  // Installed before ensurePaper so a signal during the readiness wait (up to ~2 minutes) takes
  // the same exit policy. With no manager yet there is nothing to drain: exit 130 (interrupted).
  // Ownership: only a Paper that ensurePaper spawned for us is stopped (after citizens disconnect
  // and SQLite closes). One that was already reachable is never touched, and PAPER_KEEP_RUNNING=true
  // leaves even our own spawn running.
  let paper: PaperHandle | undefined;
  const stopPaper = async (): Promise<boolean> => {
    if (!paper?.spawned) return true;
    if (paper.keptRunning) {
      logger.log(`Leaving Paper (pid ${paper.pid}) running (PAPER_KEEP_RUNNING=true).`);
      return true;
    }
    try {
      await paper.stop();
      return true;
    } catch (error) {
      logger.error("Paper stop failed:", error);
      return false;
    }
  };
  const handle = installShutdownHandlers({
    proc,
    log: (m) => logger.log(m),
    forceGraceMs: deps.forceGraceMs,
    // Stopping a Paper we spawned gets its own budget on top of the base one.
    stopTimeoutMs:
      deps.stopTimeoutMs ??
      (() => 20_000 + (paper?.spawned && !paper.keptRunning ? PAPER_STOP_BUDGET_MS : 0)),
    stop: async (): Promise<StopResult> => {
      const { manager } = started;
      if (!manager) {
        const paperStopped = await stopPaper();
        return { exitCode: EXIT_FORCED, abandoned: !paperStopped };
      }
      let closeFailed = false;
      let paperStopped = true;
      try {
        await manager.stop();
      } finally {
        try {
          await closeDashboard();
        } catch (error) {
          closeFailed = true;
          logger.error("Dashboard close failed:", error);
        }
        // Last: manager.stop() has disconnected the citizens and closed SQLite by now.
        paperStopped = await stopPaper();
      }
      // A missing report means stop() never recorded an outcome: treat it as unclean.
      return {
        abandoned: closeFailed || !paperStopped || !(manager.shutdownReport()?.clean ?? false),
      };
    },
  });

  paper = await deps.ensurePaper(config, {
    onSpawned: (spawned) => {
      paper = spawned;
    },
    isCancelled: () => handle.isShuttingDown(),
  });
  if (handle.isShuttingDown()) return; // signalled during readiness; stop() owns the exit
  if (!paper.ready) {
    logger.error(`Paper is not reachable at ${config.MINECRAFT_HOST}:${config.MINECRAFT_PORT}`);
    logger.error(
      `Start it with ${startPaperCommand()}, then re-run ${deps.startCommand ?? "pnpm sim:start"}.`,
    );
    await stopPaper(); // a Paper we spawned that never became ready must not linger
    handle.dispose();
    proc.exit(EXIT_FAILURE);
    return;
  }

  const manager = deps.createManager(config);
  started.manager = manager;

  try {
    dashboard = await deps.startDashboard(manager, config.DASHBOARD_HOST, config.DASHBOARD_PORT);
    if (handle.isShuttingDown()) {
      // Signalled while the dashboard was binding: stop() ran before it had a handle to close.
      try {
        await closeDashboard();
      } catch (error) {
        logger.error("Dashboard close failed:", error);
      }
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
    `Cognition: ${deps.cognitionLabel ?? (config.LLM_ENABLED ? `${config.LLM_PROVIDER} (${config.OLLAMA_MODEL})` : "planner/heuristic only")}`,
  );
  logger.log(
    `Human observer: join ${config.MINECRAFT_HOST}:${config.MINECRAFT_PORT} then /gamemode spectator`,
  );
  logger.log("");
  deps.onReady?.((reason) => handle.shutdown(reason));
}
