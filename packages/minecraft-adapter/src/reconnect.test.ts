/** Reconnecting: a server that stops answering must not strand a citizen for the rest of the run. */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mineflayer from "mineflayer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@civ/shared";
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
  const bots: Array<EventEmitter & { entity?: unknown }> = [];
  const createBot = vi.spyOn(mineflayer, "createBot").mockImplementation(() => {
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      quit: () => undefined,
      clearControlStates: () => undefined,
      setControlState: () => undefined,
    });
    bots.push(bot);
    return bot as unknown as ReturnType<typeof mineflayer.createBot>;
  });
  const body = new MinecraftBody({ username: "Speaker", config: loadConfig({}), lockDir });
  const spawn = () => {
    const bot = bots.at(-1)!;
    bot.entity = { position: { x: 0, y: 64, z: 0 } };
    bot.emit("spawn");
  };
  return { body, bots, createBot, spawn };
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
