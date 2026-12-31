import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "@civ/shared";
import type { DashboardHandle } from "./http-server.js";
import type { PaperHandle } from "./paper.js";
import { run, type ManagerLike } from "./run.js";
import { EXIT_ABANDONED, EXIT_FAILURE, EXIT_FORCED, EXIT_OK, type ProcessLike } from "./signals.js";

/** A Paper that was already running: we did not spawn it, so stop() must never matter. */
function foreignPaper(ready = true): PaperHandle {
  return { ready, spawned: false, keptRunning: false, stop: vi.fn(async () => undefined) };
}

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

/** Like the real process.exit, it never returns: code after it must not run. */
class FakeProcess extends EventEmitter implements ProcessLike {
  exits: number[] = [];
  exitCode: number | string | null | undefined = undefined;
  exit(code?: number): never {
    this.exits.push(code ?? 0);
    throw new ExitCalled(code ?? 0);
  }
}

const config = {
  MINECRAFT_HOST: "127.0.0.1",
  MINECRAFT_PORT: 25565,
  DASHBOARD_HOST: "127.0.0.1",
  DASHBOARD_PORT: 0,
  LLM_ENABLED: false,
} as unknown as AppConfig;

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function launch(opts: {
  start?: "gated" | "ok" | "fail";
  stop?: "gated" | "ok" | "fail";
  report?: { clean: boolean } | undefined;
  dashboardFails?: boolean;
  forceGraceMs?: number;
  port?: number;
}) {
  const { start = "ok", stop = "ok" } = opts;
  const report = "report" in opts ? opts.report : { clean: true };
  const proc = new FakeProcess();
  const order: string[] = [];
  const listenersAt: Record<string, number> = {};
  const startGate = deferred();
  const stopGate = deferred();
  startGate.promise.catch(() => undefined);
  const manager = {
    start: vi.fn(async () => {
      order.push("start");
      listenersAt.start = proc.listenerCount("SIGINT");
      if (start === "gated") await startGate.promise;
      if (start === "fail") throw new Error("connect failed");
    }),
    stop: vi.fn(async () => {
      order.push("manager.stop");
      // A real manager aborts the pending start() when stopped.
      startGate.reject(new Error("start aborted"));
      if (stop === "gated") await stopGate.promise;
      if (stop === "fail") throw new Error("stop failed");
      order.push("db.close");
    }),
    shutdownReport: () => report,
    list: () => [{ record: { name: "Ada" } }],
  } satisfies ManagerLike;
  const dashboard = {
    url: "http://127.0.0.1:0",
    close: vi.fn(async () => {
      order.push("dashboard.close");
    }),
  };
  const log = vi.fn();
  const done = run({
    config: { ...config, MINECRAFT_PORT: opts.port ?? config.MINECRAFT_PORT },
    proc,
    logger: { log, error: vi.fn() },
    ensurePaper: async () => foreignPaper(),
    createManager: () => manager,
    startDashboard: async () => {
      order.push("dashboard.start");
      listenersAt.dashboard = proc.listenerCount("SIGINT");
      if (opts.dashboardFails) throw new Error("port in use");
      return dashboard;
    },
    forceGraceMs: opts.forceGraceMs,
  });
  return { proc, order, listenersAt, manager, dashboard, stopGate, done, log };
}

describe("run (production wiring)", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    vi.useRealTimers();
  });

  it("installs handlers before the dashboard starts and before manager.start()", async () => {
    const h = launch({ start: "gated" });
    await vi.waitFor(() => expect(h.manager.start).toHaveBeenCalled());
    expect(h.listenersAt).toEqual({ dashboard: 1, start: 1 });
    expect(h.order.slice(0, 2)).toEqual(["dashboard.start", "start"]);
    h.proc.emit("SIGINT");
    await vi.waitFor(() => expect(h.proc.exits.length).toBe(1));
  });

  it("tells an observer the port this run uses", async () => {
    const h = launch({ port: 25632 });
    await h.done;
    expect(h.log).toHaveBeenCalledWith(
      "Human observer: join 127.0.0.1:25632 then /gamemode spectator",
    );
  });

  it("a signal during a delayed start stops once, closes in order, and exits nonzero", async () => {
    const h = launch({ start: "gated" });
    await vi.waitFor(() => expect(h.manager.start).toHaveBeenCalled());
    h.proc.emit("SIGINT");
    h.proc.emit("SIGTERM");
    await vi.waitFor(() => expect(h.proc.exits.length).toBe(1));
    await h.done;
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
    expect(h.order).toEqual([
      "dashboard.start",
      "start",
      "manager.stop",
      "db.close",
      "dashboard.close",
    ]);
    expect(h.proc.exits).toEqual([EXIT_FAILURE]);
  });

  it("a signal while the dashboard is still binding stops and never starts the manager", async () => {
    const proc = new FakeProcess();
    const bind = deferred<DashboardHandle>();
    const close = vi.fn(async () => undefined);
    const manager = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      shutdownReport: () => ({ clean: true }),
      list: () => [],
    } satisfies ManagerLike;
    const done = run({
      config,
      proc,
      logger: { log: vi.fn(), error: vi.fn() },
      ensurePaper: async () => foreignPaper(),
      createManager: () => manager,
      startDashboard: () => bind.promise,
    });
    await vi.waitFor(() => expect(proc.listenerCount("SIGINT")).toBe(1));
    await vi.waitFor(() => expect(proc.listenerCount("SIGINT")).toBe(1));
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    bind.resolve({ url: "x", close });
    await done;
    expect(manager.stop).toHaveBeenCalledTimes(1);
    expect(manager.start).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a bind that completes while stop is still pending closes the dashboard once", async () => {
    const proc = new FakeProcess();
    const bind = deferred<DashboardHandle>();
    const stopGate = deferred();
    const close = vi.fn(async () => undefined);
    const manager = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => stopGate.promise),
      shutdownReport: () => ({ clean: true }),
      list: () => [],
    } satisfies ManagerLike;
    const done = run({
      config,
      proc,
      logger: { log: vi.fn(), error: vi.fn() },
      ensurePaper: async () => foreignPaper(),
      createManager: () => manager,
      startDashboard: () => bind.promise,
    });
    await vi.waitFor(() => expect(proc.listenerCount("SIGINT")).toBe(1));
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(manager.stop).toHaveBeenCalled());
    bind.resolve({ url: "x", close }); // binds while manager.stop() is pending
    await done; // late-bind path closed it
    stopGate.resolve();
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it("a signal during ensurePaper exits 130 without a manager", async () => {
    const proc = new FakeProcess();
    const paper = deferred<PaperHandle>();
    const createManager = vi.fn();
    const done = run({
      config,
      proc,
      logger: { log: vi.fn(), error: vi.fn() },
      ensurePaper: () => paper.promise,
      createManager,
      startDashboard: vi.fn(),
    });
    expect(proc.listenerCount("SIGINT")).toBe(1); // installed before ensurePaper resolves
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FORCED]));
    paper.resolve(foreignPaper());
    await done;
    expect(createManager).not.toHaveBeenCalled();
  });

  it("a failing manager.start() runs the shutdown path and exits 1", async () => {
    const h = launch({ start: "fail" });
    await h.done;
    expect(h.proc.exits).toEqual([EXIT_FAILURE]);
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
    expect(h.dashboard.close).toHaveBeenCalledTimes(1);
  });

  it("a failing dashboard startup runs the shutdown path and exits 1", async () => {
    const h = launch({ dashboardFails: true });
    await h.done;
    expect(h.proc.exits).toEqual([EXIT_FAILURE]);
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
    expect(h.manager.start).not.toHaveBeenCalled();
  });

  it("clean stop exits 0", async () => {
    const h = launch({});
    await h.done;
    expect(h.proc.exits).toEqual([]);
    h.proc.emit("SIGINT");
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_OK]));
    expect(h.order.slice(-3)).toEqual(["manager.stop", "db.close", "dashboard.close"]);
  });

  it("stop resolving with an unclean report (abandoned work) exits 3", async () => {
    const h = launch({ report: { clean: false } });
    await h.done;
    h.proc.emit("SIGTERM");
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_ABANDONED]));
  });

  it("a disconnect failure surfaced as clean=false exits 3", async () => {
    const h = launch({ report: { clean: false } });
    await h.done;
    h.proc.emit("SIGHUP");
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_ABANDONED]));
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
  });

  it("a missing shutdown report is treated as unclean", async () => {
    const h = launch({ report: undefined });
    await h.done;
    h.proc.emit("SIGINT");
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_ABANDONED]));
  });

  it("a rejecting manager.stop() exits 1 and still closes the dashboard", async () => {
    const h = launch({ stop: "fail" });
    await h.done;
    h.proc.emit("SIGINT");
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_FAILURE]));
    expect(h.dashboard.close).toHaveBeenCalledTimes(1);
  });

  it("a fatal error during a pending graceful stop upgrades the exit to 1", async () => {
    const h = launch({ stop: "gated" });
    await h.done;
    h.proc.emit("SIGINT");
    await vi.waitFor(() => expect(h.manager.stop).toHaveBeenCalled());
    h.proc.emit("unhandledRejection", new Error("late"));
    h.proc.emit("uncaughtException", new Error("later"));
    h.stopGate.resolve();
    await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_FAILURE]));
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
  });

  it("a second signal forces exit 130 when stop is stuck", async () => {
    vi.useFakeTimers();
    const h = launch({ stop: "gated", forceGraceMs: 50 });
    await vi.advanceTimersByTimeAsync(0);
    h.proc.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(0);
    h.proc.emit("SIGINT");
    await expect(vi.advanceTimersByTimeAsync(60)).rejects.toThrow("exit(130)");
    expect(h.proc.exits).toEqual([EXIT_FORCED]);
    expect(h.manager.stop).toHaveBeenCalledTimes(1);
  });

  it("exits 1 without creating a manager when Paper is unreachable", async () => {
    const proc = new FakeProcess();
    const createManager = vi.fn();
    await expect(
      run({
        config,
        proc,
        logger: { log: vi.fn(), error: vi.fn() },
        ensurePaper: async () => foreignPaper(false),
        createManager,
        startDashboard: vi.fn(),
      }),
    ).rejects.toBeInstanceOf(ExitCalled);
    expect(proc.exits).toEqual([EXIT_FAILURE]);
    expect(createManager).not.toHaveBeenCalled();
  });

  describe("spawned Paper ownership", () => {
    function ownedPaper(
      opts: { order?: string[]; stop?: () => Promise<void>; kept?: boolean } = {},
    ) {
      const stop = vi.fn(async () => {
        opts.order?.push("paper.stop");
        await opts.stop?.();
      });
      const paper: PaperHandle = {
        ready: true,
        spawned: true,
        keptRunning: opts.kept ?? false,
        pid: 99,
        stop,
      };
      return { paper, stop };
    }

    async function runWith(paper: PaperHandle, report: { clean: boolean } = { clean: true }) {
      const proc = new FakeProcess();
      const order: string[] = [];
      const manager = {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => {
          order.push("manager.stop", "db.close");
        }),
        shutdownReport: () => report,
        list: () => [],
      } satisfies ManagerLike;
      const logger = { log: vi.fn(), error: vi.fn() };
      await run({
        config: { ...config, MINECRAFT_HOST: "127.0.0.1", MINECRAFT_PORT: 25631 },
        proc,
        logger,
        ensurePaper: async (_c, hooks) => {
          hooks.onSpawned?.(paper);
          return paper;
        },
        createManager: () => manager,
        startDashboard: async () => ({
          url: "x",
          close: async () => {
            order.push("dashboard.close");
          },
        }),
      });
      return { proc, order, manager, logger };
    }

    it("tells a watcher the address of the server it really uses", async () => {
      const h = await runWith(ownedPaper().paper);
      expect(h.logger.log).toHaveBeenCalledWith(expect.stringContaining("join 127.0.0.1:25631 "));
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_OK]));
    });

    it("stops the Paper we spawned last, after the manager (citizens, SQLite) and dashboard", async () => {
      const order: string[] = [];
      const { paper, stop } = ownedPaper({ order });
      const h = await runWith(paper);
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_OK]));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(h.order).toEqual(["manager.stop", "db.close", "dashboard.close"]);
      expect(order).toEqual(["paper.stop"]);
      expect(stop.mock.invocationCallOrder[0] ?? 0).toBeGreaterThan(
        h.manager.stop.mock.invocationCallOrder[0] ?? Infinity,
      );
    });

    it("a Paper stop failure exits 3 (unclean)", async () => {
      const { paper } = ownedPaper({
        stop: async () => {
          throw new Error("still running after a forced kill");
        },
      });
      const h = await runWith(paper);
      h.proc.emit("SIGTERM");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_ABANDONED]));
      expect(h.logger.error).toHaveBeenCalledWith("Paper stop failed:", expect.any(Error));
    });

    it("an unclean manager report plus a clean Paper stop is still 3", async () => {
      const { paper, stop } = ownedPaper();
      const h = await runWith(paper, { clean: false });
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_ABANDONED]));
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it("manager.stop() rejecting still stops our Paper and exits 1", async () => {
      const { paper, stop } = ownedPaper();
      const h = await runWith(paper);
      h.manager.stop.mockRejectedValueOnce(new Error("boom"));
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_FAILURE]));
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it("PAPER_KEEP_RUNNING: a kept Paper is left alone and the exit is clean", async () => {
      const { paper, stop } = ownedPaper({ kept: true });
      const h = await runWith(paper);
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_OK]));
      expect(stop).not.toHaveBeenCalled();
      expect(h.logger.log).toHaveBeenCalledWith(expect.stringContaining("PAPER_KEEP_RUNNING"));
    });

    it("a Paper we did not spawn is never stopped", async () => {
      const paper = foreignPaper();
      const h = await runWith(paper);
      h.proc.emit("SIGINT");
      await vi.waitFor(() => expect(h.proc.exits).toEqual([EXIT_OK]));
      expect(paper.stop).not.toHaveBeenCalled();
    });

    it("a signal during the readiness wait stops the spawned Paper and exits 130", async () => {
      const proc = new FakeProcess();
      const { paper, stop } = ownedPaper();
      const gate = deferred<PaperHandle>();
      const done = run({
        config,
        proc,
        logger: { log: vi.fn(), error: vi.fn() },
        ensurePaper: (_c, hooks) => {
          hooks.onSpawned?.({ ...paper, ready: false });
          return gate.promise;
        },
        createManager: vi.fn(),
        startDashboard: vi.fn(),
      });
      proc.emit("SIGINT");
      await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FORCED]));
      expect(stop).toHaveBeenCalledTimes(1);
      gate.resolve({ ...paper, ready: false });
      await done;
    });

    it("a spawned Paper that never became ready is stopped before exit 1", async () => {
      const proc = new FakeProcess();
      const { paper, stop } = ownedPaper();
      await expect(
        run({
          config,
          proc,
          logger: { log: vi.fn(), error: vi.fn() },
          ensurePaper: async () => ({ ...paper, ready: false }),
          createManager: vi.fn(),
          startDashboard: vi.fn(),
        }),
      ).rejects.toBeInstanceOf(ExitCalled);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(proc.exits).toEqual([EXIT_FAILURE]);
    });
  });
});
