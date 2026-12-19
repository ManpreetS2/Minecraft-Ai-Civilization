import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MinecraftBody } from "@civ/minecraft-adapter";
import { createEvent, fail, loadConfig, ok } from "@civ/shared";
import { OperationTracker } from "./lifecycle.js";
import { AgentManager } from "./manager.js";
import { CivilizationStore } from "./store.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function testConfig(path: string) {
  return loadConfig({
    DATABASE_PATH: path,
    LLM_ENABLED: "false",
    AUTO_START_PAPER: "false",
    SIM_CITIZEN_COUNT: "0",
  });
}

describe("OperationTracker", () => {
  it("drains deferred work before closing and blocks late writes", async () => {
    const tracker = new OperationTracker();
    const gate = deferred<string>();
    let wroteAfterClose = false;

    const op = tracker.track(
      gate.promise.then((value) => {
        if (tracker.canWrite()) {
          return value;
        }
        wroteAfterClose = true;
        return value;
      }),
    );

    const drain = tracker.drainAndClose(2_000);
    expect(tracker.isShuttingDown).toBe(true);
    expect(tracker.canAcceptWork()).toBe(false);
    expect(tracker.canWrite()).toBe(true);

    gate.resolve("ok");
    await op;
    const result = await drain;
    expect(result.attempted).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.fullyDrained).toBe(true);
    expect(tracker.isClosed).toBe(true);
    expect(tracker.canWrite()).toBe(false);
    expect(wroteAfterClose).toBe(false);

    const again = await tracker.drainAndClose();
    expect(again.fullyDrained).toBe(true);
  });

  it("shares one drain across concurrent callers", async () => {
    const tracker = new OperationTracker();
    const gate = deferred<void>();
    void tracker.track(gate.promise);
    const first = tracker.drainAndClose(2_000);
    const second = tracker.drainAndClose(2_000);
    expect(second).toBe(first);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.fullyDrained).toBe(true);
  });

  it("does not create unhandled rejections when an active or draining op rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const active = new OperationTracker();
      let rejectActive!: (error: unknown) => void;
      const activeOp = new Promise<never>((_, reject) => {
        rejectActive = reject;
      });
      const activeTracked = active.track(activeOp);
      expect(active.size).toBe(1);
      rejectActive(new Error("active action failed"));
      await expect(activeTracked).rejects.toThrow("active action failed");
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(active.size).toBe(0);

      const draining = new OperationTracker();
      let rejectDraining!: (error: unknown) => void;
      const drainingOp = new Promise<never>((_, reject) => {
        rejectDraining = reject;
      });
      const drainingTracked = draining.track(drainingOp);
      const drain = draining.drainAndClose(2_000);
      expect(draining.isShuttingDown).toBe(true);
      rejectDraining(new Error("drain action failed"));
      await expect(drainingTracked).rejects.toThrow("drain action failed");
      const result = await drain;
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(result.fullyDrained).toBe(true);
      expect(result.remaining).toBe(0);
      expect(draining.size).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not create unhandled rejections when discarded after close", async () => {
    const tracker = new OperationTracker();
    await tracker.drainAndClose();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectConnect!: (error: unknown) => void;
      let rejectCognition!: (error: unknown) => void;
      let rejectAction!: (error: unknown) => void;
      const connect = new Promise<never>((_, reject) => {
        rejectConnect = reject;
      });
      const cognition = new Promise<never>((_, reject) => {
        rejectCognition = reject;
      });
      const action = new Promise<never>((_, reject) => {
        rejectAction = reject;
      });
      void tracker.track(connect);
      void tracker.track(cognition);
      void tracker.track(action);
      rejectConnect(new Error("connect failed"));
      rejectCognition(new Error("cognition failed"));
      rejectAction(new Error("action failed"));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(tracker.size).toBe(0);
      expect(tracker.isClosed).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("still surfaces operational failures to awaiters after close", async () => {
    const tracker = new OperationTracker();
    await tracker.drainAndClose();
    let rejectOp!: (error: unknown) => void;
    const cognition = new Promise<never>((_, reject) => {
      rejectOp = reject;
    });
    const tracked = tracker.track(cognition);
    rejectOp(new Error("cognition failed"));
    await expect(tracked).rejects.toThrow("cognition failed");
  });

  it("does not count late rejected work as drained-in when already closed", async () => {
    const tracker = new OperationTracker();
    const result = await tracker.drainAndClose();
    expect(result.fullyDrained).toBe(true);
    let rejectAction!: (error: unknown) => void;
    const action = new Promise<never>((_, reject) => {
      rejectAction = reject;
    });
    void tracker.track(action);
    rejectAction(new Error("late action"));
    await expect(action).rejects.toThrow("late action");
    expect(tracker.size).toBe(0);
    const again = await tracker.drainAndClose();
    expect(again.fullyDrained).toBe(true);
  });

  it("times out without claiming fullyDrained and clears the timer", async () => {
    const tracker = new OperationTracker();
    const gate = deferred<void>();
    void tracker.track(gate.promise);
    const result = await tracker.drainAndClose(40);
    expect(result.timedOut).toBe(true);
    expect(result.fullyDrained).toBe(false);
    expect(result.remaining).toBeGreaterThan(0);
    expect(tracker.isClosed).toBe(true);
    expect(tracker.canWrite()).toBe(false);
    gate.resolve();
    await Promise.resolve();
  });
});

describe("AgentManager shutdown safety", () => {
  it("is idempotent and does not throw when late callbacks try to persist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-shutdown-"));
    const path = join(dir, "shutdown.sqlite");
    const store = new CivilizationStore(path);
    const decide = deferred<{ goal: "gather_food"; priority: number; reason: string }>();
    const cognition = {
      name: "test-deferred",
      decide: () => decide.promise,
    };

    const manager = new AgentManager(testConfig(path), store, cognition);
    const lateWrite = manager["ops"].track(
      decide.promise.then((decision) => {
        manager["persistLlmCall"]({
          citizenId: "citizen_atlas",
          latencyMs: 1,
          ok: true,
          goal: decision.goal,
          reason: decision.reason,
        });
      }),
    );

    const stopOnce = manager.stop();
    await Promise.resolve();
    decide.resolve({ goal: "gather_food", priority: 0.5, reason: "deferred after stop started" });
    await lateWrite;
    await stopOnce;

    expect(store.isOpen()).toBe(false);
    await expect(manager.stop()).resolves.toBeUndefined();
    expect(
      store.safeWrite("should-skip", () =>
        store.appendEvent(createEvent("ErrorOccurred", { error: "x" })),
      ),
    ).toEqual({ ok: false, reason: "closed" });
  });

  it("shares one shutdown across concurrent stop() calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-shutdown-"));
    const path = join(dir, "concurrent.sqlite");
    const store = new CivilizationStore(path);
    const gate = deferred<void>();
    const manager = new AgentManager(testConfig(path), store);
    void manager["ops"].track(gate.promise);

    const first = manager.stop();
    const second = manager.stop();
    expect(second).toBe(first);
    gate.resolve();
    await Promise.all([first, second]);
    expect(store.isOpen()).toBe(false);
    const drain = manager.lastShutdownDrain();
    expect(drain?.fullyDrained).toBe(true);
  });

  it("records incomplete drain when operations remain after timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-shutdown-"));
    const path = join(dir, "timeout.sqlite");
    const store = new CivilizationStore(path);
    const gate = deferred<void>();
    const manager = new AgentManager(testConfig(path), store);
    void manager["ops"].track(gate.promise);

    // Force a short drain by replacing drainAndClose on the tracker instance.
    const original = manager["ops"].drainAndClose.bind(manager["ops"]);
    manager["ops"].drainAndClose = (timeoutMs = 8_000) => original(Math.min(timeoutMs, 30));

    await manager.stop();
    const drain = manager.lastShutdownDrain();
    expect(drain?.timedOut).toBe(true);
    expect(drain?.fullyDrained).toBe(false);
    expect(drain?.remaining).toBeGreaterThan(0);
    expect(store.isOpen()).toBe(false);
    gate.resolve();
  });

  it("rejects start after shutdown and interrupts startup acceptance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-shutdown-"));
    const path = join(dir, "startup.sqlite");
    const store = new CivilizationStore(path);
    const manager = new AgentManager(testConfig(path), store);

    await manager.stop();
    await expect(manager.start(1)).rejects.toThrow(/shutting down|after stop/i);

    const freshStore = new CivilizationStore(join(dir, "startup2.sqlite"));
    const fresh = new AgentManager(testConfig(join(dir, "startup2.sqlite")), freshStore);
    expect(fresh["shouldContinueStartup"]()).toBe(false);
    // running=false initially
    fresh["running"] = true;
    expect(fresh["shouldContinueStartup"]()).toBe(true);
    fresh["ops"].drainAndClose(1);
    await Promise.resolve();
    // After shutdown begins, startup must not continue.
    expect(fresh["ops"].canAcceptWork()).toBe(false);
    expect(fresh["shouldContinueStartup"]()).toBe(false);
    await fresh.stop();
  });
});

class ControllableBody extends MinecraftBody {
  readonly connectGate = deferred<void>();
  connectCalls = 0;
  private online = false;
  private aborted = false;

  override get connected(): boolean {
    return this.online;
  }

  override async connect() {
    this.connectCalls += 1;
    await this.connectGate.promise;
    if (this.aborted || this.isDeceased()) {
      this.online = false;
      return fail("CANCELLED", "startup-interrupted", 0);
    }
    this.online = true;
    return ok({ username: this.username }, 1);
  }

  override async disconnect(reason = "shutdown"): Promise<void> {
    this.aborted = true;
    this.online = false;
    await super.disconnect(reason);
  }
}

describe("tick/shutdown overlap", () => {
  it("waits for a suspended tick and does not read SQLite after close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-tick-"));
    const path = join(dir, "tick.sqlite");
    const store = new CivilizationStore(path);
    const entered = deferred<void>();
    const resume = deferred<void>();
    let readsAfterClose = 0;
    const orig = store.getSettlement.bind(store);
    store.getSettlement = () => {
      if (!store.isOpen()) {
        readsAfterClose += 1;
        throw new Error("getSettlement after close");
      }
      return orig();
    };

    const manager = new AgentManager(testConfig(path), store, undefined, {
      afterTickReads: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    manager["running"] = true;
    const tickP = manager["tick"]() as Promise<void>;
    await entered.promise;
    expect(store.isOpen()).toBe(true);

    const stopP = manager.stop();
    resume.resolve();
    await tickP;
    await stopP;

    expect(store.isOpen()).toBe(false);
    expect(readsAfterClose).toBe(0);
    expect(manager.lastShutdownDrain()?.fullyDrained).toBe(true);
  });

  it("reports incomplete shutdown when a suspended tick outlives the drain timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-tick-"));
    const path = join(dir, "tick-timeout.sqlite");
    const store = new CivilizationStore(path);
    const entered = deferred<void>();
    const resume = deferred<void>();
    let readsAfterClose = 0;
    const orig = store.getSettlement.bind(store);
    store.getSettlement = () => {
      if (!store.isOpen()) {
        readsAfterClose += 1;
        throw new Error("getSettlement after close");
      }
      return orig();
    };

    const manager = new AgentManager(testConfig(path), store, undefined, {
      drainTimeoutMs: 40,
      afterTickReads: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    manager["running"] = true;
    const tickP = manager["tick"]() as Promise<void>;
    await entered.promise;

    await manager.stop();
    expect(store.isOpen()).toBe(false);
    expect(manager.lastShutdownDrain()?.timedOut).toBe(true);
    expect(manager.lastShutdownDrain()?.fullyDrained).toBe(false);

    resume.resolve();
    await tickP;
    expect(readsAfterClose).toBe(0);
  });

  it("does not overlap tick executions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-tick-"));
    const path = join(dir, "overlap.sqlite");
    const store = new CivilizationStore(path);
    let concurrent = 0;
    let maxConcurrent = 0;
    const manager = new AgentManager(testConfig(path), store, undefined, {
      beforeTick: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent -= 1;
      },
    });
    manager["running"] = true;
    await Promise.all([manager["tick"]() as Promise<void>, manager["tick"]() as Promise<void>]);
    expect(maxConcurrent).toBe(1);
    await manager.stop();
  });
});

describe("startup connection/shutdown races", () => {
  it("disconnects a late connection and does not leave the bot online", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-conn-"));
    const path = join(dir, "conn.sqlite");
    const store = new CivilizationStore(path);
    const bodies: ControllableBody[] = [];
    const manager = new AgentManager(testConfig(path), store, undefined, {
      bodyFactory: (options) => {
        const body = new ControllableBody({ ...options, lockDir: dir });
        bodies.push(body);
        return body;
      },
    });

    const startP = manager.start(1);
    const deadline = Date.now() + 2_000;
    while (bodies.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.connectCalls).toBe(1);

    const stopP = manager.stop();
    bodies[0]?.connectGate.resolve();
    await startP;
    await stopP;

    expect(bodies[0]?.connected).toBe(false);
    expect(store.isOpen()).toBe(false);
  });

  it("does not start a second citizen connect after shutdown begins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-conn-"));
    const path = join(dir, "conn2.sqlite");
    const store = new CivilizationStore(path);
    const bodies: ControllableBody[] = [];
    const manager = new AgentManager(testConfig(path), store, undefined, {
      bodyFactory: (options) => {
        const body = new ControllableBody({ ...options, lockDir: dir });
        bodies.push(body);
        return body;
      },
    });

    const startP = manager.start(2);
    const deadline = Date.now() + 2_000;
    while (bodies.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bodies).toHaveLength(1);

    const stopP = manager.stop();
    bodies[0]?.connectGate.resolve();
    await startP;
    await stopP;

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.connected).toBe(false);
  });

  it("rejected connect during shutdown is an awaited failure, not an unhandled rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-conn-"));
    const path = join(dir, "conn-reject.sqlite");
    const store = new CivilizationStore(path);
    const bodies: ControllableBody[] = [];
    const manager = new AgentManager(testConfig(path), store, undefined, {
      bodyFactory: (options) => {
        const body = new ControllableBody({ ...options, lockDir: dir });
        bodies.push(body);
        return body;
      },
    });

    const startP = manager.start(1);
    const deadline = Date.now() + 2_000;
    while (bodies.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bodies).toHaveLength(1);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const stopP = manager.stop();
      bodies[0]?.connectGate.reject(new Error("socket hangup"));
      await expect(startP).rejects.toThrow("socket hangup");
      await stopP;
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("discarded rejected cognition and action promises after stop are not unhandled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-conn-"));
    const path = join(dir, "post-stop.sqlite");
    const store = new CivilizationStore(path);
    const manager = new AgentManager(testConfig(path), store);
    await manager.stop();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectCognition!: (error: unknown) => void;
      let rejectAction!: (error: unknown) => void;
      const cognition = new Promise<never>((_, reject) => {
        rejectCognition = reject;
      });
      const action = new Promise<never>((_, reject) => {
        rejectAction = reject;
      });
      void manager["ops"].track(cognition);
      void manager["ops"].track(action);
      rejectCognition(new Error("llm timeout"));
      rejectAction(new Error("dig failed"));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

class SpawnedBody extends MinecraftBody {
  disconnectError?: Error;
  disconnectCalls = 0;

  override get connected(): boolean {
    return true;
  }

  override observe(): ReturnType<MinecraftBody["observe"]> {
    return {
      username: this.username,
      connected: true,
      spawned: true,
      position: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 5,
      isNight: false,
      inventory: [],
      players: [],
      nearby: [],
    } as ReturnType<MinecraftBody["observe"]>;
  }

  override async disconnect(reason = "shutdown"): Promise<void> {
    this.disconnectCalls += 1;
    if (this.disconnectError) throw this.disconnectError;
    await super.disconnect(reason);
  }
}

type TickableManager = {
  citizens: Map<string, unknown>;
  config: never;
  tickCitizen: (citizen: unknown, settlement: unknown, needs: string[]) => Promise<void>;
};

function spawnedBody(manager: AgentManager, dir: string, name: string, id: string): SpawnedBody {
  return new SpawnedBody({
    username: name,
    config: (manager as unknown as TickableManager).config,
    events: manager.events,
    citizenId: id,
    reconnect: false,
    allowRespawn: false,
    lockDir: dir,
  });
}

function seedCitizen(manager: AgentManager, dir: string, name: string, id: string) {
  const citizen = {
    record: {
      id,
      name,
      minecraftUsername: name,
      createdAt: new Date().toISOString(),
      occupation: "citizen",
      status: "online",
      health: 20,
      hunger: 20,
    },
    body: spawnedBody(manager, dir, name, id),
    busy: false,
    lastLlmAt: 0,
    lastChatAt: 0,
  };
  (manager as unknown as TickableManager).citizens.set(id, citizen);
  return citizen;
}

function realTickManager(
  dir: string,
  file: string,
  cognition: { name: string; decide: () => Promise<unknown> },
  hooks: { drainTimeoutMs?: number } = {},
  env: Record<string, string> = {},
) {
  const path = join(dir, file);
  const store = new CivilizationStore(path);
  const config = loadConfig({
    DATABASE_PATH: path,
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: "0",
    AUTO_START_PAPER: "false",
    SIM_CITIZEN_COUNT: "0",
    ...env,
  });
  const manager = new AgentManager(config, store, cognition as never, hooks);
  return { manager, store };
}

describe("community context across shutdown", () => {
  it("does not start legacy shared-state actions for a community citizen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-scope-action-"));
    const { manager, store } = realTickManager(
      dir,
      "scope.sqlite",
      {
        name: "unused",
        decide: async () => ({ goal: "gather_food", priority: 0.5, reason: "food" }),
      },
      {},
      { LLM_ENABLED: "false" },
    );
    const citizen = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    store.upsertCitizen(citizen.record as never);
    const audit = { actor: "orchestrator-config" as const, reason: "test setup" };
    store.upsertCommunity("north", "North", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    const observe = citizen.body.observe.bind(citizen.body);
    vi.spyOn(citizen.body, "observe").mockImplementation(() => ({
      ...observe(),
      food: 20,
      inventory: [{ name: "oak_log", count: 8 }],
      isNight: true,
      nearby: [
        {
          id: 1,
          name: "zombie",
          type: "mob",
          hostile: true,
          position: { x: 1, y: 64, z: 1 },
          distance: 9,
        },
      ],
    }));
    const getBot = vi.spyOn(citizen.body, "getBot");
    const shared = store.getSettlement();
    await (manager as unknown as TickableManager).tickCitizen(citizen, shared, ["NEED_FOOD"]);
    expect(getBot).not.toHaveBeenCalled();
    expect(manager.events.getRecent(20).some((event) => event.type === "TaskStarted")).toBe(false);
    const refusal = manager.events.getRecent(20).find((event) => event.type === "TaskFailed");
    expect(refusal?.payload.code).toBe("UNSUPPORTED_ACTION");
    expect(refusal?.payload.error).toMatch(/not available/);
    expect(store.getSettlement()).toEqual(shared);
    await manager.stop();
  });

  it("does not expose shared settlement needs and drains the citizen decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-scope-shutdown-"));
    const gate = deferred<{ goal: "gather_food"; priority: number; reason: string }>();
    let seenNeeds: unknown;
    const { manager, store } = realTickManager(
      dir,
      "scope.sqlite",
      {
        name: "deferred",
        decide: ((prompt: { settlementNeeds: unknown }) => {
          seenNeeds = prompt.settlementNeeds;
          return gate.promise;
        }) as never,
      },
      { drainTimeoutMs: 2_000 },
    );
    const citizen = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    store.upsertCitizen(citizen.record as never);
    const audit = { actor: "orchestrator-config" as const, reason: "test setup" };
    store.upsertCommunity("north", "North", audit);
    store.addCommunityMember("north", "citizen_atlas", audit);
    const shared = { ...store.getSettlement(), needs: ["NEED_FOOD", "NEED_WOOD"] };
    await (manager as unknown as TickableManager).tickCitizen(citizen, shared, shared.needs);
    expect(seenNeeds).toEqual([]);
    const stop = manager.stop();
    gate.resolve({ goal: "gather_food", priority: 0.5, reason: "food" });
    await stop;
    expect(manager.shutdownReport()?.drain.fullyDrained).toBe(true);
    expect(store.isOpen()).toBe(false);
  });
});

describe("real tickCitizen cognition callbacks across shutdown", () => {
  const settlement = { needs: [] };

  async function runCase(resolveBeforeTimeout: boolean, outcome: "resolve" | "reject") {
    const dir = mkdtempSync(join(tmpdir(), "civ-realtick-"));
    const gate = deferred<{ goal: "gather_food"; priority: number; reason: string }>();
    const { manager, store } = realTickManager(
      dir,
      `${resolveBeforeTimeout}-${outcome}.sqlite`,
      { name: "deferred", decide: () => gate.promise },
      { drainTimeoutMs: resolveBeforeTimeout ? 2_000 : 40 },
    );
    const citizen = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await (manager as unknown as TickableManager).tickCitizen(citizen, settlement, ["food"]);
      expect(manager.pendingOperationCount()).toBeGreaterThan(0);

      const stopP = manager.stop();
      if (resolveBeforeTimeout) {
        if (outcome === "resolve")
          gate.resolve({ goal: "gather_food", priority: 0.5, reason: "late" });
        else gate.reject(new Error("llm timeout"));
        await stopP;
        expect(manager.shutdownReport()?.drain.fullyDrained).toBe(true);
        expect(manager.shutdownReport()?.clean).toBe(true);
      } else {
        await stopP;
        expect(manager.shutdownReport()?.drain.timedOut).toBe(true);
        expect(manager.shutdownReport()?.clean).toBe(false);
        expect(store.isOpen()).toBe(false);
        if (outcome === "resolve")
          gate.resolve({ goal: "gather_food", priority: 0.5, reason: "after timeout" });
        else gate.reject(new Error("llm timeout after close"));
      }
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(store.isOpen()).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  it("drains a deferred decision that resolves before the timeout", () => runCase(true, "resolve"));
  it("drains a deferred decision that rejects before the timeout", () => runCase(true, "reject"));
  it("discards a decision that resolves after the drain timeout", () => runCase(false, "resolve"));
  it("owns a rejection that arrives after the drain timeout", () => runCase(false, "reject"));
});

describe("disconnect failure during shutdown", () => {
  it("disconnects remaining citizens, closes the store, and reports an unclean stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-disc-"));
    const { manager, store } = realTickManager(dir, "disc.sqlite", {
      name: "none",
      decide: () => new Promise(() => undefined),
    });
    const first = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    const second = seedCitizen(manager, dir, "Boreas", "citizen_boreas");
    first.body.disconnectError = new Error("teardown exploded");

    await expect(manager.stop()).resolves.toBeUndefined();
    expect(first.body.disconnectCalls).toBe(1);
    expect(second.body.disconnectCalls).toBe(1);
    expect(store.isOpen()).toBe(false);
    expect(manager.shutdownReport()).toMatchObject({
      clean: false,
      disconnectFailures: ["citizen_atlas"],
    });
    await expect(manager.stop()).resolves.toBeUndefined();
  });
});

class ActionBody extends SpawnedBody {
  readonly equipGate = deferred<void>();
  equipCalls = 0;
  private readonly fakeBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    food: 5,
    inventory: { items: () => [{ name: "bread", count: 2 }] },
    equip: () => {
      this.equipCalls += 1;
      return this.equipGate.promise;
    },
    consume: async () => undefined,
  };

  override getBot(): ReturnType<MinecraftBody["getBot"]> {
    return this.fakeBot as unknown as ReturnType<MinecraftBody["getBot"]>;
  }

  override observe(): ReturnType<MinecraftBody["observe"]> {
    return {
      ...super.observe(),
      inventory: [{ name: "bread", count: 2 }],
    } as ReturnType<MinecraftBody["observe"]>;
  }
}

describe("real tickCitizen -> executePlan action callbacks across shutdown", () => {
  const settlement = { needs: [], food: 0, tools: 0 };

  async function runAction(beforeTimeout: boolean, outcome: "resolve" | "reject") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = mkdtempSync(join(tmpdir(), "civ-action-"));
    const { manager, store } = realTickManager(
      dir,
      `action-${beforeTimeout}-${outcome}.sqlite`,
      { name: "none", decide: () => new Promise(() => undefined) },
      { drainTimeoutMs: 8_000 },
      { LLM_ENABLED: "false" },
    );
    const body = new ActionBody({
      username: "Atlas",
      config: (manager as unknown as TickableManager).config,
      events: manager.events,
      citizenId: "citizen_atlas",
      reconnect: false,
      allowRespawn: false,
      lockDir: dir,
    });
    const citizen = {
      record: {
        id: "citizen_atlas",
        name: "Atlas",
        minecraftUsername: "Atlas",
        createdAt: new Date().toISOString(),
        occupation: "citizen",
        status: "online",
        health: 20,
        hunger: 5,
      },
      body,
      busy: false,
      lastLlmAt: 0,
      lastChatAt: 0,
    };
    (manager as unknown as TickableManager).citizens.set("citizen_atlas", citizen);

    const order: string[] = [];
    const types: string[] = [];
    manager.events.on((e) => {
      types.push(e.type);
      order.push(`event:${e.type}:${store.isOpen() ? "open" : "closed"}`);
    });
    const origClose = store.close.bind(store);
    store.close = () => {
      order.push(`close:pending=${manager.pendingOperationCount()}`);
      origClose();
    };
    const writesAfterClose: string[] = [];
    for (const method of [
      "appendEvent",
      "upsertCitizen",
      "addMemory",
      "saveSettlement",
      "saveRelationship",
      "logLlmCall",
    ] as const) {
      const original = (store[method] as (...a: unknown[]) => unknown).bind(store);
      (store as unknown as Record<string, unknown>)[method] = (...a: unknown[]) => {
        if (!store.isOpen()) writesAfterClose.push(method);
        return original(...a);
      };
    }
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const settle = () => {
      if (outcome === "resolve") body.equipGate.resolve();
      else body.equipGate.reject(new Error("equip failed"));
    };
    try {
      await (manager as unknown as TickableManager).tickCitizen(citizen, settlement, ["food"]);
      expect(body.equipCalls).toBe(1);
      expect(manager.pendingOperationCount()).toBe(1);
      expect(citizen.busy).toBe(true);

      const stopP = manager.stop();
      await vi.advanceTimersByTimeAsync(0);
      // Write gate: in-flight action may still persist until the tracker closes.
      expect(store.isOpen()).toBe(true);

      if (beforeTimeout) {
        await vi.advanceTimersByTimeAsync(7_999);
        expect(store.isOpen()).toBe(true);
        settle();
        await stopP;
        const report = manager.shutdownReport();
        expect(report?.drain).toMatchObject({ fullyDrained: true, timedOut: false, remaining: 0 });
        expect(report?.clean).toBe(true);
        // Settled action finished its events before the DB closed.
        expect(types).toContain(outcome === "resolve" ? "ActionCompleted" : "ActionFailed");
        expect(order.findIndex((o) => o.startsWith("close:"))).toBeGreaterThan(
          order.findIndex((o) =>
            o.startsWith(outcome === "resolve" ? "event:ActionCompleted" : "event:ActionFailed"),
          ),
        );
        expect(order.find((o) => o.startsWith("close:"))).toBe("close:pending=0");
        expect(citizen.busy).toBe(false);
      } else {
        await vi.advanceTimersByTimeAsync(8_000);
        await stopP;
        const report = manager.shutdownReport();
        expect(report?.drain).toMatchObject({ timedOut: true, fullyDrained: false, remaining: 1 });
        expect(report?.clean).toBe(false);
        expect(store.isOpen()).toBe(false);
        expect(order.find((o) => o.startsWith("close:"))).toBe("close:pending=1");
        settle();
        await vi.advanceTimersByTimeAsync(0);
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        // The abandoned action settles after close: it may finish, but must not write.
        expect(manager.pendingOperationCount()).toBe(0);
        expect(citizen.busy).toBe(false);
        expect(writesAfterClose).toEqual([]);
      }
      await new Promise((r) => setImmediate(r));
      expect(store.isOpen()).toBe(false);
      expect(writesAfterClose).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  }

  it("drains an action that resolves before the drain timeout", () => runAction(true, "resolve"));
  it("drains an action that rejects before the drain timeout", () => runAction(true, "reject"));
  it("abandons an action that resolves after the drain timeout without touching the closed DB", () =>
    runAction(false, "resolve"));
  it("abandons an action that rejects after the drain timeout without unhandled rejection", () =>
    runAction(false, "reject"));
});

describe("stop() resilience and retry safety", () => {
  const never = { name: "none", decide: () => new Promise(() => undefined) };

  it("continues cleanup and reports unclean when SimulationStopped emission throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-emit-"));
    const { manager, store } = realTickManager(dir, "emit.sqlite", never);
    const first = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    const second = seedCitizen(manager, dir, "Boreas", "citizen_boreas");
    const realEmit = manager.events.emit.bind(manager.events);
    manager.events.emit = ((event: { type: string }) => {
      if (event.type === "SimulationStopped") throw new Error("listener exploded");
      return realEmit(event as never);
    }) as typeof manager.events.emit;

    await expect(manager.stop()).resolves.toBeUndefined();
    expect(first.body.disconnectCalls).toBe(1);
    expect(second.body.disconnectCalls).toBe(1);
    expect(store.isOpen()).toBe(false);
    expect(manager.shutdownReport()).toMatchObject({
      clean: false,
      cleanupFailures: ["emit SimulationStopped"],
    });
  });

  it("reports unclean when the store close throws and still unsubscribes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-close-"));
    const { manager, store } = realTickManager(dir, "close.sqlite", never);
    seedCitizen(manager, dir, "Atlas", "citizen_atlas");
    const originalClose = store.close.bind(store);
    store.close = () => {
      originalClose();
      throw new Error("close exploded");
    };

    await expect(manager.stop()).resolves.toBeUndefined();
    expect(manager.shutdownReport()).toMatchObject({
      clean: false,
      cleanupFailures: ["close store"],
    });
    expect(manager["unsubscribeEvents"]).toBeUndefined();
  });

  it("a retried stop after an unexpected failure keeps the original unclean drain outcome", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const dir = mkdtempSync(join(tmpdir(), "civ-retry-"));
      const { manager } = realTickManager(dir, "retry.sqlite", never, { drainTimeoutMs: 50 });
      const gate = deferred<void>();
      void manager["ops"].track(gate.promise);
      const citizen = seedCitizen(manager, dir, "Atlas", "citizen_atlas");
      let fail = true;
      const originalDisconnect = citizen.body.disconnect.bind(citizen.body);
      citizen.body.disconnect = async (reason?: string) => {
        if (fail) {
          fail = false;
          // Simulates an unexpected throw that escapes the per-step guards.
          Object.defineProperty(citizen.record, "status", {
            configurable: true,
            set() {
              throw new Error("record exploded");
            },
            get: () => "online",
          });
        }
        return originalDisconnect(reason);
      };
      const first = manager.stop().then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(String(await first)).toContain("record exploded");
      expect(manager.shutdownReport()?.drain.timedOut).toBe(true);

      Object.defineProperty(citizen.record, "status", {
        configurable: true,
        writable: true,
        value: "online",
      });
      await expect(manager.stop()).resolves.toBeUndefined();
      expect(manager.shutdownReport()?.drain).toMatchObject({
        timedOut: true,
        fullyDrained: false,
      });
      expect(manager.shutdownReport()?.clean).toBe(false);
      gate.resolve();
    } finally {
      vi.useRealTimers();
    }
  });
});
