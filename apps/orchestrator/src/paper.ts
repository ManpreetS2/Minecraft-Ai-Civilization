import net from "node:net";
import { execFile, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createEvent, workspaceRoot, type AppConfig, type EventBus } from "@civ/shared";

/** Phases of a managed Paper stop. Their sum bounds stop() and is added to the shutdown watchdog. */
export const PAPER_GRACEFUL_MS = 20_000;
export const PAPER_TERM_MS = 5_000;
export const PAPER_KILL_MS = 5_000;
export const PAPER_STOP_BUDGET_MS = PAPER_GRACEFUL_MS + PAPER_TERM_MS + PAPER_KILL_MS;

const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 2_000;

/**
 * What ensurePaper hands back. `spawned` is true only for a Paper process THIS process started;
 * a server that was already reachable is never touched, so its stop() is a no-op.
 */
export interface PaperHandle {
  /** The server accepted a TCP connection. */
  ready: boolean;
  /** This process started the Paper process. */
  spawned: boolean;
  /** Spawned with PAPER_KEEP_RUNNING: detached on purpose, stop() leaves it alone. */
  keptRunning: boolean;
  pid?: number;
  /** Idempotent. Resolves once the Paper we spawned is gone; rejects if it could not be stopped. */
  stop(): Promise<void>;
}

/** The slice of ChildProcess that ensurePaper uses (a fake in tests). */
export interface PaperChild {
  pid?: number;
  stdin: {
    write(chunk: string): unknown;
    end(): unknown;
    on(event: "error", listener: () => void): unknown;
  } | null;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  unref(): unknown;
}

export interface PaperDeps {
  platform: NodeJS.Platform;
  spawn(
    command: string,
    args: string[],
    options: { cwd: string; detached: boolean; keepStdin: boolean },
  ): PaperChild;
  portOpen(host: string, port: number): Promise<boolean>;
  /** process.kill. A negative pid targets a process group (POSIX only). */
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Runs `taskkill` with these args; rejects on a nonzero exit. */
  taskkill(args: string[]): Promise<void>;
  now(): number;
  log(message: string): void;
}

export interface PaperHooks {
  /** Called as soon as the child exists, before readiness, so a signal during the wait can stop it. */
  onSpawned?(handle: PaperHandle): void;
  /** Polled during the readiness wait; true abandons it (the caller is shutting down). */
  isCancelled?(): boolean;
  /** Overrides config.PAPER_KEEP_RUNNING (dev CLIs that deliberately leave Paper up). */
  keepRunning?: boolean;
}

export function taskkillArgs(pid: number, force: boolean): string[] {
  return ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
}

/** Windows kills the tree with taskkill /T; a POSIX Paper we started detached leads its own group. */
export function signalTarget(platform: NodeJS.Platform, pid: number): number {
  return platform === "win32" ? pid : -pid;
}

export const defaultPaperDeps: PaperDeps = {
  platform: process.platform,
  spawn: (command, args, { cwd, detached, keepStdin }) =>
    spawn(command, args, {
      cwd,
      detached,
      stdio: [keepStdin ? "pipe" : "ignore", "ignore", "ignore"],
      windowsHide: true,
    }),
  portOpen: (host, port) => portOpen(host, port),
  kill: (pid, signal) => process.kill(pid, signal),
  taskkill: (args) =>
    new Promise<void>((done, fail) => {
      execFile("taskkill", args, { windowsHide: true }, (error) => (error ? fail(error) : done()));
    }),
  now: () => Date.now(),
  log: (m) => console.log(m),
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolves true if `exited` settles within ms, false on timeout. The timer never outlives it. */
function within(exited: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    exited.then(() => true),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function foreignHandle(ready: boolean): PaperHandle {
  return { ready, spawned: false, keptRunning: false, stop: () => Promise.resolve() };
}

export async function ensurePaper(
  config: AppConfig,
  events?: EventBus,
  hooks: PaperHooks = {},
  deps: PaperDeps = defaultPaperDeps,
): Promise<PaperHandle> {
  if (await deps.portOpen(config.MINECRAFT_HOST, config.MINECRAFT_PORT)) {
    events?.emit(createEvent("PaperServerReady", { alreadyRunning: true }));
    return foreignHandle(true);
  }
  if (!config.AUTO_START_PAPER || hooks.isCancelled?.()) {
    return foreignHandle(false);
  }

  const keepRunning = hooks.keepRunning ?? config.PAPER_KEEP_RUNNING;
  const cwd = config.PAPER_DIR ? resolve(config.PAPER_DIR) : `${workspaceRoot()}/server`;
  const startedAt = deps.now();
  // Marker visible in the process command line, so an operator can tell our Paper from any other.
  const marker = `civ-owner-${process.pid}-${startedAt}`;
  const heap = config.PAPER_HEAP;
  const child = deps.spawn(
    "java",
    [`-Xms${heap}`, `-Xmx${heap}`, `-Dciv.paper.owner=${marker}`, "-jar", "paper.jar", "--nogui"],
    {
      cwd,
      // Keep-running: detached + unref'd (owner decision). Managed: on POSIX a detached child is
      // its own process-group leader so the whole tree can be signalled; on Windows we use taskkill /T.
      detached: keepRunning || deps.platform !== "win32",
      keepStdin: !keepRunning,
    },
  );
  const pid = child.pid;

  let exited = false;
  let spawnError: Error | undefined;
  let onExit!: () => void;
  const exitPromise = new Promise<void>((r) => {
    onExit = r;
  });
  child.on("exit", () => {
    exited = true;
    onExit();
  });
  child.on("error", (error) => {
    spawnError = error; // e.g. java not on PATH: no 'exit' follows
    exited = true;
    onExit();
  });
  child.stdin?.on("error", () => undefined); // EPIPE once Paper is gone

  let handle: PaperHandle;
  if (keepRunning) {
    child.unref();
    handle = { ready: false, spawned: true, keptRunning: true, pid, stop: () => Promise.resolve() };
  } else {
    let stopping: Promise<void> | undefined;
    // Only ever signals the pid we spawned, and never after it exited (so never a recycled pid).
    const terminate = async (force: boolean): Promise<void> => {
      if (pid === undefined || exited) return;
      try {
        if (deps.platform === "win32") await deps.taskkill(taskkillArgs(pid, force));
        else deps.kill(signalTarget(deps.platform, pid), force ? "SIGKILL" : "SIGTERM");
      } catch {
        // Already gone (ESRCH / taskkill "not found"), or refused: the exit wait decides.
      }
    };
    const doStop = async (): Promise<void> => {
      if (exited) return;
      deps.log(`Stopping Paper (pid ${pid}, ${marker})...`);
      try {
        child.stdin?.write("stop\n");
        child.stdin?.end();
      } catch {
        // stdin already closed
      }
      if (await within(exitPromise, PAPER_GRACEFUL_MS)) return;
      deps.log(`Paper did not stop within ${PAPER_GRACEFUL_MS}ms; terminating pid ${pid}.`);
      await terminate(false);
      if (await within(exitPromise, PAPER_TERM_MS)) return;
      deps.log(`Paper ignored terminate; killing the process tree of pid ${pid}.`);
      await terminate(true);
      if (await within(exitPromise, PAPER_KILL_MS)) return;
      throw new Error(`Paper (pid ${pid}) is still running after a forced kill`);
    };
    handle = {
      ready: false,
      spawned: true,
      keptRunning: false,
      pid,
      stop: () => (stopping ??= doStop()),
    };
  }
  hooks.onSpawned?.(handle);

  const deadline = startedAt + READY_TIMEOUT_MS;
  while (deps.now() < deadline && !exited) {
    if (hooks.isCancelled?.()) return handle;
    if (await deps.portOpen(config.MINECRAFT_HOST, config.MINECRAFT_PORT)) {
      handle.ready = true;
      events?.emit(createEvent("PaperServerReady", { started: true, pid }));
      return handle;
    }
    await sleep(READY_POLL_MS);
  }
  if (spawnError) deps.log(`Failed to start Paper: ${spawnError.message}`);
  return handle;
}

export function portOpen(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolvePort) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolvePort(false);
    }, timeoutMs);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolvePort(true);
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolvePort(false);
    });
  });
}
