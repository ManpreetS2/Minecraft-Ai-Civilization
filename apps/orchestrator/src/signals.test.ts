import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXIT_ABANDONED,
  EXIT_FAILURE,
  EXIT_FORCED,
  EXIT_OK,
  SHUTDOWN_SIGNALS,
  installShutdownHandlers,
  type ProcessLike,
  type StopResult,
} from "./signals.js";

class FakeProcess extends EventEmitter implements ProcessLike {
  exits: number[] = [];
  exitCode: number | string | null | undefined = undefined;
  exit(code?: number): never {
    this.exits.push(code ?? 0);
    throw new Error(`exit(${code ?? 0})`); // real process.exit never returns
  }
}

function setup(
  stop: () => Promise<StopResult | void>,
  extra: { forceGraceMs?: number; stopTimeoutMs?: number } = {},
) {
  const proc = new FakeProcess();
  const handle = installShutdownHandlers({ proc, stop, log: vi.fn(), ...extra });
  return { proc, handle };
}

describe("installShutdownHandlers", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    vi.useRealTimers();
  });

  it.each(SHUTDOWN_SIGNALS)("%s stops once, then exits 0", async (signal) => {
    const order: string[] = [];
    const { proc } = setup(async () => {
      order.push("stop");
    });
    const origExit = proc.exit.bind(proc);
    proc.exit = (code?: number): never => {
      order.push("exit");
      return origExit(code);
    };
    proc.emit(signal);
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    expect(order).toEqual(["stop", "exit"]);
  });

  it("does not stop twice when signals repeat during shutdown", async () => {
    let release!: () => void;
    const stop = vi.fn(() => new Promise<void>((r) => (release = r)));
    const { proc } = setup(stop);
    proc.emit("SIGINT");
    proc.emit("SIGTERM");
    proc.emit("SIGBREAK");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(proc.exits).toEqual([]);
    release();
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("forces exit 130 after the grace when a second signal arrives and stop hangs", () => {
    vi.useFakeTimers();
    const stop = vi.fn(() => new Promise<void>(() => undefined));
    const { proc } = setup(stop, { forceGraceMs: 1000 });
    proc.emit("SIGINT");
    proc.emit("SIGINT");
    proc.emit("SIGINT"); // a third does not re-arm the timer
    vi.advanceTimersByTime(999);
    expect(proc.exits).toEqual([]);
    expect(() => vi.advanceTimersByTime(1)).toThrow("exit(130)");
    expect(proc.exits).toEqual([EXIT_FORCED]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("forces exit if stop exceeds the overall timeout", () => {
    vi.useFakeTimers();
    const { proc } = setup(() => new Promise<void>(() => undefined), { stopTimeoutMs: 500 });
    proc.emit("SIGTERM");
    expect(() => vi.advanceTimersByTime(500)).toThrow("exit(130)");
    expect(proc.exits).toEqual([EXIT_FORCED]);
  });

  it("exits once with failure code when stop rejects", async () => {
    const { proc } = setup(async () => {
      throw new Error("db busy");
    });
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FAILURE]));
  });

  it("uncaughtException runs stop (DB close) and exits 1", async () => {
    const stop = vi.fn(async () => undefined);
    const { proc } = setup(stop);
    proc.emit("uncaughtException", new Error("boom"));
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FAILURE]));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("unhandledRejection runs stop and exits 1", async () => {
    const stop = vi.fn(async () => undefined);
    const { proc } = setup(stop);
    proc.emit("unhandledRejection", new Error("nope"));
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FAILURE]));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("beforeExit runs stop; a later signal does not stop again", async () => {
    const stop = vi.fn(async () => undefined);
    const { proc } = setup(stop);
    proc.emit("beforeExit");
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit exit code on clean stop", async () => {
    const { proc, handle } = setup(async () => undefined);
    await handle.shutdown("test", 7).catch(() => undefined); // fake exit throws, as the real one never returns
    expect(proc.exits).toEqual([7]);
  });

  it("exits with the abandoned code when stop reports abandoned work", async () => {
    const { proc } = setup(async () => ({ abandoned: true }));
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_ABANDONED]));
  });

  it("exits 0 when stop reports a clean drain", async () => {
    const { proc } = setup(async () => ({ abandoned: false }));
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
  });

  it("a signal during startup stops once while start is still in flight", async () => {
    const order: string[] = [];
    let finishStart!: () => void;
    const start = new Promise<void>((r) => (finishStart = r));
    const stop = vi.fn(async () => {
      order.push("stop");
    });
    const proc = new FakeProcess();
    installShutdownHandlers({ proc, stop, log: vi.fn() }); // installed before start
    const starting = start.then(() => order.push("started"));
    proc.emit("SIGHUP"); // console closed while citizens are still connecting
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_OK]));
    finishStart();
    await starting;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["stop", "started"]);
  });

  it("a pending stop sets a nonzero natural-exit status, upgraded by later failures", async () => {
    let release!: () => void;
    const { proc } = setup(() => new Promise<void>((r) => (release = r)));
    proc.emit("SIGINT");
    expect(proc.exitCode).toBe(EXIT_FORCED); // never 0 while shutdown is incomplete
    proc.emit("unhandledRejection", new Error("late"));
    expect(proc.exitCode).toBe(EXIT_FAILURE);
    release();
    await vi.waitFor(() => expect(proc.exits).toEqual([EXIT_FAILURE]));
  });

  it("holds the event loop open with a ref'd watchdog while stop() is pending", () => {
    const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const { handle } = setup(() => new Promise<void>(() => undefined), { stopTimeoutMs: 60_000 });
    void handle.shutdown("test");
    const during = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    expect(during).toBe(before + 1); // unref'd timers do not appear here
    handle.dispose();
    const after = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    expect(after).toBe(before);
  });

  describe("real process: stop() pends on a promise that keeps nothing else alive", () => {
    const signalsUrl = new URL("./signals.ts", import.meta.url).href;
    const runChild = (body: string) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import { installShutdownHandlers } from ${JSON.stringify(signalsUrl)};
const log = () => {};
${body}`,
        ],
        { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 20_000 },
      );

    it("exits 130 when the watchdog fires, never 0", () => {
      const r = runChild(
        `const h = installShutdownHandlers({ proc: process, log, stopTimeoutMs: 300, stop: () => new Promise(() => {}) });
h.shutdown("startup failure", 1);`,
      );
      expect(r.status).toBe(EXIT_FORCED);
    });

    it("exits 130 for a signal-less idle shutdown too", () => {
      const r = runChild(
        `const h = installShutdownHandlers({ proc: process, log, stopTimeoutMs: 300, stop: () => new Promise(() => {}) });
h.shutdown("SIGINT");`,
      );
      expect(r.status).toBe(EXIT_FORCED);
    });

    it("exits 0 only when stop resolved clean", () => {
      const r = runChild(
        `const h = installShutdownHandlers({ proc: process, log, stopTimeoutMs: 5000, stop: () => new Promise((res) => setImmediate(res)) });
h.shutdown("SIGINT");`,
      );
      expect(r.status).toBe(EXIT_OK);
    });
  });

  it("dispose removes all listeners", () => {
    const { proc, handle } = setup(async () => undefined);
    handle.dispose();
    for (const s of [
      ...SHUTDOWN_SIGNALS,
      "uncaughtException",
      "unhandledRejection",
      "beforeExit",
    ]) {
      expect(proc.listenerCount(s)).toBe(0);
    }
  });
});
