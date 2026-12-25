/** Reconnecting: a server that stops answering must not strand a citizen for the rest of the run. */
import { EventEmitter } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mineflayer from "mineflayer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus, loadConfig, type SimEvent } from "@civ/shared";
import { MinecraftBody } from "./minecraft-body.js";

const CONNECT_TIMEOUT_MS = 45_000;
let lockDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  lockDir = mkdtempSync(join(tmpdir(), "civ-reconnect-"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(lockDir, { recursive: true, force: true });
});

function setup() {
  const bots: Array<EventEmitter & { entity?: unknown; respawn: ReturnType<typeof vi.fn> }> = [];
  const events = new EventBus();
  const seen: SimEvent[] = [];
  events.on((event) => seen.push(event));
  const createBot = vi.spyOn(mineflayer, "createBot").mockImplementation(() => {
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      quit: () => undefined,
      respawn: vi.fn(),
      players: {},
      entities: {},
      clearControlStates: () => undefined,
      setControlState: () => undefined,
    });
    bots.push(bot);
    return bot as unknown as ReturnType<typeof mineflayer.createBot>;
  });
  const body = new MinecraftBody({
    username: "Speaker",
    config: loadConfig({}),
    lockDir,
    events,
    allowRespawn: true,
  });
  const spawn = () => {
    const bot = bots.at(-1)!;
    bot.entity = { position: { x: 0, y: 64, z: 0 } };
    bot.emit("spawn");
  };
  return { body, bots, createBot, seen, spawn };
}

describe("reconnecting", () => {
  it("tries again after an attempt that the server never answered", async () => {
    const t = setup();
    const first = t.body.connect();
    t.spawn();
    expect((await first).success).toBe(true);

    t.bots[0]!.emit("end", "socketClosed");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.createBot).toHaveBeenCalledTimes(2);

    // The server accepts the connection and says nothing until the attempt times out.
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 6_000);
    expect(t.createBot).toHaveBeenCalledTimes(3);

    t.spawn();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.body.connected).toBe(true);
    await t.body.disconnect();
  });

  it("does not try again once stopped", async () => {
    const t = setup();
    const attempt = t.body.connect();
    await t.body.disconnect();
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS + 120_000);
    expect((await attempt).success).toBe(false);
    expect(t.createBot).toHaveBeenCalledTimes(1);
  });
});

describe("a respawn the server never answers", () => {
  /** Dead on a live connection, with every respawn request lost. */
  const strand = async () => {
    const t = setup();
    const first = t.body.connect();
    t.spawn();
    await first;
    t.bots[0]!.emit("death");
    await vi.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000 + 20_000);
    expect(t.bots[0]!.respawn).toHaveBeenCalledTimes(4);
    return t;
  };

  it("is asked for again on a new connection", async () => {
    const t = await strand();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.createBot).toHaveBeenCalledTimes(2);

    t.bots[1]!.emit("death");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.bots[1]!.respawn).toHaveBeenCalledTimes(1);
    t.spawn();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(t.createBot).toHaveBeenCalledTimes(2);
    expect(t.body.observe().spawned).toBe(true);
    const count = (type: string) => t.seen.filter((event) => event.type === type).length;
    expect(count("CitizenBodyDied")).toBe(1);
    expect(count("CitizenDisconnected")).toBe(1);
    expect(count("CitizenRespawned")).toBe(1);
    await t.body.disconnect();
  });

  it("stops after three new connections, and says so", async () => {
    const t = await strand();
    // Every new connection lands on the death screen again.
    t.createBot.mockImplementation(
      ((create) => (options) => {
        const bot = create(options);
        queueMicrotask(() => bot.emit("death"));
        return bot;
      })(t.createBot.getMockImplementation()!),
    );
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(t.createBot).toHaveBeenCalledTimes(4);
    // A body that is not spawned is never asked for a decision, so the wait costs nothing.
    expect(t.body.observe().spawned).toBe(false);
    const failures = t.seen.filter((event) => event.payload.code === "RESPAWN_FAILED");
    expect(failures).toHaveLength(4);
    expect(failures.at(-1)!.payload.error).toMatch(/giving up/);
    await t.body.disconnect();
  });
});

describe("a refused connection", () => {
  it("is one disconnect, with the true reason", async () => {
    vi.useRealTimers();
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as AddressInfo;
    await new Promise((done) => closed.close(done));
    const events = new EventBus();
    const reasons: unknown[] = [];
    events.on((event) => {
      if (event.type === "CitizenDisconnected") reasons.push(event.payload.reason);
    });
    const body = new MinecraftBody({
      username: "Refused",
      config: loadConfig({ MINECRAFT_HOST: "127.0.0.1", MINECRAFT_PORT: String(port) }),
      lockDir,
      events,
      reconnect: false,
    });
    const result = await body.connect();
    await new Promise((done) => setTimeout(done, 200));
    await body.disconnect();
    expect(result).toMatchObject({ error: "Disconnected before spawn: connection-refused" });
    expect(reasons).toEqual(["connection-refused"]);
  });
});
