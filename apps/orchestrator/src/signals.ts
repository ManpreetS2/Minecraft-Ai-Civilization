/**
 * Process shutdown wiring, kept free of globals so it can be tested with a fake process.
 *
 * Node on Windows only delivers SIGINT reliably; SIGBREAK (Ctrl+Break) and SIGHUP (console
 * window close) are the other signals it can emit there. SIGTERM is registered for POSIX.
 * Registering a signal the platform never emits is harmless.
 */

export const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const;

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
/**
 * Fixed policy: a forced exit (repeated signal or stop timeout) always reports 130, the
 * conventional 128 + SIGINT, regardless of which signal started the shutdown.
 */
export const EXIT_FORCED = 130;
/** stop() finished but reported abandoned in-flight work (e.g. drain timeout). */
export const EXIT_ABANDONED = 3;

export interface StopResult {
  abandoned?: boolean;
  /** Minimum exit status for this stop (e.g. EXIT_FORCED when the run was interrupted before startup finished). */
  exitCode?: number;
}

export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code?: number): unknown;
  /** Status Node uses if the process exits on its own (event loop drained). */
  exitCode?: number | string | null;
}

export interface ShutdownOptions {
  proc: ProcessLike;
  /** Releases resources (must close the DB). May reject. */
  stop: () => Promise<StopResult | void>;
  log?: (message: string) => void;
  /** After a repeated signal, how long a stuck stop() gets before the exit is forced. */
  forceGraceMs?: number;
  /** Upper bound on stop() from the first trigger, regardless of further signals. */
  stopTimeoutMs?: number | (() => number);
}

export interface ShutdownHandle {
  /** Idempotent: every caller shares one stop() and one exit. */
  shutdown(reason: string, exitCode?: number): Promise<void>;
  /** True once any shutdown has been requested. */
  isShuttingDown(): boolean;
  dispose(): void;
}

/** Higher wins: explicit/fatal codes outrank abandoned work, which outranks success. */
function severity(code: number): number {
  if (code === EXIT_OK) return 0;
  return code === EXIT_ABANDONED ? 1 : 2;
}

export function installShutdownHandlers(options: ShutdownOptions): ShutdownHandle {
  const { proc, stop } = options;
  const log = options.log ?? ((m: string) => console.log(m));
  const forceGraceMs = options.forceGraceMs ?? 3_000;
  const resolveStopTimeout = (): number => {
    const t = options.stopTimeoutMs;
    return (typeof t === "function" ? t() : t) ?? 20_000;
  };

  let shutdownPromise: Promise<void> | undefined;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  // Most severe status requested so far; later fatal events upgrade it while stop() is pending.
  let requested = EXIT_OK;
  const escalate = (code: number): void => {
    if (severity(code) > severity(requested)) requested = code;
    // Until stop() settles, a natural exit means shutdown is incomplete, so it must never be 0.
    if (pending) proc.exitCode = pendingStatus();
  };
  let pending = false;
  const pendingStatus = (): number => (requested === EXIT_FAILURE ? EXIT_FAILURE : EXIT_FORCED);

  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    pending = false;
    proc.exitCode = code;
    if (forceTimer) clearTimeout(forceTimer);
    if (watchdog) clearTimeout(watchdog);
    proc.exit(code);
  };

  const shutdown = (reason: string, exitCode: number = EXIT_OK): Promise<void> => {
    escalate(exitCode);
    if (shutdownPromise) return shutdownPromise;
    log(`Stopping simulation (${reason})...`);
    pending = true;
    proc.exitCode = pendingStatus();
    const stopTimeoutMs = resolveStopTimeout();
    // Deliberately ref'd: a pending stop() may hold no handles, and an empty event loop would
    // otherwise end the process before the watchdog could fire.
    watchdog = setTimeout(() => {
      log(`Shutdown did not finish within ${stopTimeoutMs}ms; forcing exit.`);
      exitOnce(EXIT_FORCED);
    }, stopTimeoutMs);
    shutdownPromise = (async () => {
      try {
        const result = await stop();
        if (result?.abandoned) escalate(EXIT_ABANDONED);
        if (result?.exitCode) escalate(result.exitCode);
      } catch (error) {
        console.error("Shutdown failed:", error);
        escalate(EXIT_FAILURE);
      } finally {
        exitOnce(requested);
      }
    })();
    return shutdownPromise;
  };

  const trigger = (reason: string, code?: number): void => {
    shutdown(reason, code).catch((error: unknown) => {
      console.error("Shutdown handler failed:", error);
      exitOnce(EXIT_FAILURE);
    });
  };

  const onSignal = (signal: string): void => {
    if (shutdownPromise) {
      // Repeated signal while stopping: do not stop again, just bound how long we wait.
      if (!forceTimer && !exited) {
        log(
          `${signal} received again; forcing exit in ${forceGraceMs}ms if shutdown is still running.`,
        );
        forceTimer = setTimeout(() => exitOnce(EXIT_FORCED), forceGraceMs);
        forceTimer.unref?.();
      }
      return;
    }
    trigger(signal);
  };

  const listeners = new Map<string, (...args: unknown[]) => void>();
  const listen = (event: string, listener: (...args: unknown[]) => void): void => {
    try {
      proc.on(event, listener);
      listeners.set(event, listener);
    } catch {
      // Signal not supported on this platform.
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) listen(signal, () => onSignal(signal));
  listen("uncaughtException", (error) => {
    console.error("Uncaught exception:", error);
    trigger("uncaughtException", EXIT_FAILURE);
  });
  listen("unhandledRejection", (reason) => {
    console.error("Unhandled rejection:", reason);
    trigger("unhandledRejection", EXIT_FAILURE);
  });
  // Event loop drained without an explicit exit: still close the DB.
  listen("beforeExit", () => {
    trigger("beforeExit");
  });

  return {
    shutdown,
    isShuttingDown: () => shutdownPromise !== undefined,
    dispose() {
      for (const [event, listener] of listeners) proc.off(event, listener);
      listeners.clear();
      if (forceTimer) clearTimeout(forceTimer);
      if (watchdog) clearTimeout(watchdog);
    },
  };
}
