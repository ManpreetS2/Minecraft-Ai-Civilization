import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "@civ/shared";
import {
  PAPER_GRACEFUL_MS,
  PAPER_KILL_MS,
  PAPER_TERM_MS,
  ensurePaper,
  signalTarget,
  taskkillArgs,
  type PaperChild,
  type PaperDeps,
} from "./paper.js";

type Behaviour = "stops-on-stdin" | "stops-on-soft-terminate" | "stops-on-force" | "never-stops";

class FakeChild extends EventEmitter implements PaperChild {
  pid = 4242;
  written: string[] = [];
  stdinEnded = false;
  unrefCalled = false;
  stdin = {
    write: (chunk: string) => {
      this.written.push(chunk);
      if (this.behaviour === "stops-on-stdin" && chunk.trim() === "stop") this.exit();
    },
    end: () => {
      this.stdinEnded = true;
    },
    on: () => undefined,
  };
  constructor(public behaviour: Behaviour) {
    super();
  }
  exit(): void {
    this.emit("exit", 0, null);
  }
  unref(): void {
    this.unrefCalled = true;
  }
}

const config = {
  MINECRAFT_HOST: "127.0.0.1",
  MINECRAFT_PORT: 25565,
  AUTO_START_PAPER: true,
  PAPER_KEEP_RUNNING: false,
  PAPER_HEAP: "1G",
  PAPER_DIR: "C:/tmp/paper",
} as unknown as AppConfig;

function harness(
  platform: NodeJS.Platform,
  behaviour: Behaviour,
  opts: { portUp?: () => boolean } = {},
) {
  const child = new FakeChild(behaviour);
  const calls: string[] = [];
  const spawned: { args: string[]; detached: boolean; keepStdin: boolean; cwd: string }[] = [];
  let up = false;
  const deps: PaperDeps = {
    platform,
    spawn: vi.fn((_cmd, args, options) => {
      spawned.push({ args, ...options });
      return child;
    }),
    portOpen: vi.fn(async () => opts.portUp?.() ?? up),
    kill: vi.fn((pid, signal) => {
      calls.push(`kill ${pid} ${signal}`);
      if (signal === "SIGTERM" && behaviour === "stops-on-soft-terminate") child.exit();
      if (signal === "SIGKILL" && behaviour === "stops-on-force") child.exit();
    }),
    taskkill: vi.fn(async (args) => {
      calls.push(`taskkill ${args.join(" ")}`);
      const force = args.includes("/F");
      if (!force && behaviour === "stops-on-soft-terminate") child.exit();
      if (force && behaviour === "stops-on-force") child.exit();
    }),
    now: () => Date.now(),
    log: vi.fn(),
  };
  return { child, calls, spawned, deps, setUp: (v: boolean) => (up = v) };
}

async function spawnReady(h: ReturnType<typeof harness>, keepRunning?: boolean) {
  const pending = ensurePaper(config, undefined, { keepRunning }, h.deps);
  await vi.advanceTimersByTimeAsync(0);
  h.setUp(true);
  await vi.advanceTimersByTimeAsync(2_000);
  return pending;
}

describe("ensurePaper ownership", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a Paper that was already reachable is not spawned and stop() touches nothing", async () => {
    const h = harness("win32", "never-stops", { portUp: () => true });
    const paper = await ensurePaper(config, undefined, {}, h.deps);
    expect(paper).toMatchObject({ ready: true, spawned: false });
    await paper.stop();
    await paper.stop();
    expect(h.deps.spawn).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expect(h.child.written).toEqual([]);
  });

  it("AUTO_START_PAPER=false neither spawns nor reports ready", async () => {
    const h = harness("linux", "never-stops");
    const paper = await ensurePaper({ ...config, AUTO_START_PAPER: false }, undefined, {}, h.deps);
    expect(paper).toMatchObject({ ready: false, spawned: false });
    expect(h.deps.spawn).not.toHaveBeenCalled();
  });

  it("spawns with our marker, its own cwd/heap, and stdin kept for a graceful stop", async () => {
    const h = harness("linux", "stops-on-stdin");
    const paper = await spawnReady(h);
    expect(paper).toMatchObject({ ready: true, spawned: true, keptRunning: false, pid: 4242 });
    const only = h.spawned[0];
    if (!only) throw new Error("not spawned");
    expect(only.args.slice(0, 2)).toEqual(["-Xms1G", "-Xmx1G"]);
    expect(only.args[2]).toMatch(/^-Dciv\.paper\.owner=civ-owner-\d+-\d+$/);
    expect(only.args.slice(3)).toEqual(["-jar", "paper.jar", "--nogui"]);
    expect(only.keepStdin).toBe(true);
    expect(only.detached).toBe(true); // POSIX: own process group
    expect(only.cwd).toMatch(/paper$/);
  });

  it("Windows does not detach a managed Paper (tree is killed with taskkill /T)", async () => {
    const h = harness("win32", "stops-on-stdin");
    await spawnReady(h);
    expect(h.spawned[0]?.detached).toBe(false);
  });

  it("PAPER_KEEP_RUNNING: detached, unref'd, stop() never signals or writes", async () => {
    const h = harness("win32", "never-stops");
    const paper = await spawnReady(h, true);
    expect(paper).toMatchObject({ ready: true, spawned: true, keptRunning: true });
    expect(h.spawned[0]).toMatchObject({ detached: true, keepStdin: false });
    expect(h.child.unrefCalled).toBe(true);
    await paper.stop();
    expect(h.calls).toEqual([]);
    expect(h.child.written).toEqual([]);
  });

  it("an early Paper exit ends the readiness wait with ready=false", async () => {
    const h = harness("linux", "never-stops");
    const pending = ensurePaper(config, undefined, {}, h.deps);
    await vi.advanceTimersByTimeAsync(0);
    h.child.exit();
    await vi.advanceTimersByTimeAsync(2_000);
    const paper = await pending;
    expect(paper).toMatchObject({ ready: false, spawned: true });
    await paper.stop(); // already gone: nothing to do
    expect(h.child.written).toEqual([]);
  });

  it("a spawn error (java missing) ends the wait without throwing", async () => {
    const h = harness("linux", "never-stops");
    const pending = ensurePaper(config, undefined, {}, h.deps);
    await vi.advanceTimersByTimeAsync(0);
    h.child.emit("error", new Error("spawn java ENOENT"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await pending).ready).toBe(false);
    expect(h.deps.log).toHaveBeenCalledWith(expect.stringContaining("ENOENT"));
  });

  it("cancellation during the readiness wait returns the handle so the caller can stop it", async () => {
    const h = harness("linux", "stops-on-stdin");
    let cancelled = false;
    let seen: unknown;
    const pending = ensurePaper(
      config,
      undefined,
      { isCancelled: () => cancelled, onSpawned: (p) => (seen = p) },
      h.deps,
    );
    await vi.advanceTimersByTimeAsync(0);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(2_000);
    const paper = await pending;
    expect(seen).toBe(paper);
    expect(paper.ready).toBe(false);
    await paper.stop();
    expect(h.child.written).toEqual(["stop\n"]);
  });
});

describe("Paper stop() escalation (fake clock)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("graceful: writes `stop` to stdin and does not signal anything", async () => {
    const h = harness("linux", "stops-on-stdin");
    const paper = await spawnReady(h);
    await paper.stop();
    expect(h.child.written).toEqual(["stop\n"]);
    expect(h.child.stdinEnded).toBe(true);
    expect(h.calls).toEqual([]);
  });

  it("double stop is single-flight and idempotent", async () => {
    const h = harness("linux", "stops-on-stdin");
    const paper = await spawnReady(h);
    const first = paper.stop();
    const second = paper.stop();
    expect(second).toBe(first);
    await first;
    await paper.stop();
    expect(h.child.written).toEqual(["stop\n"]);
  });

  it("POSIX escalation: stdin -> SIGTERM to the group -> SIGKILL to the group", async () => {
    const h = harness("linux", "stops-on-force");
    const paper = await spawnReady(h);
    const done = paper.stop();
    await vi.advanceTimersByTimeAsync(PAPER_GRACEFUL_MS - 1);
    expect(h.calls).toEqual([]); // still waiting for the graceful stop
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toEqual(["kill -4242 SIGTERM"]);
    await vi.advanceTimersByTimeAsync(PAPER_TERM_MS);
    await done;
    expect(h.calls).toEqual(["kill -4242 SIGTERM", "kill -4242 SIGKILL"]);
  });

  it("POSIX: SIGTERM is enough when Paper honours it (no SIGKILL)", async () => {
    const h = harness("darwin", "stops-on-soft-terminate");
    const paper = await spawnReady(h);
    const done = paper.stop();
    await vi.advanceTimersByTimeAsync(PAPER_GRACEFUL_MS);
    await done;
    expect(h.calls).toEqual(["kill -4242 SIGTERM"]);
  });

  it("Windows escalation: stdin -> taskkill /T -> taskkill /T /F, by our pid only", async () => {
    const h = harness("win32", "stops-on-force");
    const paper = await spawnReady(h);
    const done = paper.stop();
    await vi.advanceTimersByTimeAsync(PAPER_GRACEFUL_MS);
    await vi.advanceTimersByTimeAsync(PAPER_TERM_MS);
    await done;
    expect(h.calls).toEqual(["taskkill /PID 4242 /T", "taskkill /PID 4242 /T /F"]);
    expect(h.deps.kill).not.toHaveBeenCalled();
  });

  it("rejects when Paper survives the forced kill, and a retry returns the same outcome", async () => {
    const h = harness("win32", "never-stops");
    const paper = await spawnReady(h);
    const done = paper.stop();
    const assertion = expect(done).rejects.toThrow(/still running after a forced kill/);
    await vi.advanceTimersByTimeAsync(PAPER_GRACEFUL_MS + PAPER_TERM_MS + PAPER_KILL_MS);
    await assertion;
    expect(paper.stop()).toBe(done);
  });

  it("a process that exits on its own before stop() is never signalled (no pid reuse)", async () => {
    const h = harness("linux", "never-stops");
    const paper = await spawnReady(h);
    h.child.exit();
    await paper.stop();
    expect(h.calls).toEqual([]);
    expect(h.child.written).toEqual([]);
  });

  it("a kill that throws (ESRCH) falls through to the exit wait instead of failing early", async () => {
    const h = harness("linux", "stops-on-force");
    vi.mocked(h.deps.kill).mockImplementation(() => {
      throw new Error("ESRCH");
    });
    const paper = await spawnReady(h);
    const done = paper.stop();
    const assertion = expect(done).rejects.toThrow(/still running/);
    await vi.advanceTimersByTimeAsync(PAPER_GRACEFUL_MS + PAPER_TERM_MS + PAPER_KILL_MS);
    await assertion;
  });
});

describe("command construction", () => {
  it("taskkill targets the pid with /T, adding /F only when forced", () => {
    expect(taskkillArgs(77, false)).toEqual(["/PID", "77", "/T"]);
    expect(taskkillArgs(77, true)).toEqual(["/PID", "77", "/T", "/F"]);
  });

  it("POSIX signals the process group (negative pid); Windows never does", () => {
    expect(signalTarget("linux", 77)).toBe(-77);
    expect(signalTarget("darwin", 77)).toBe(-77);
    expect(signalTarget("win32", 77)).toBe(77);
  });
});
