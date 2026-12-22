/** Respawning: who sends it, how soon after repeated deaths, and never a tight loop. */
import { EventEmitter } from "node:events";
import mineflayer from "mineflayer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, loadConfig, type SimEvent } from "@civ/shared";
import { MinecraftBody } from "./minecraft-body.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(allowRespawn = true, alive = true) {
  vi.useFakeTimers();
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    username: "Speaker",
    players: {},
    entities: {},
    time: { timeOfDay: 1000 },
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: { items: () => [], slots: [] },
    respawn: vi.fn(),
    clearControlStates: () => undefined,
    setControlState: () => undefined,
  });
  const events = new EventBus();
  const seen: SimEvent[] = [];
  events.on((event) => seen.push(event));
  const body = new MinecraftBody({
    username: "Speaker",
    config: loadConfig({}),
    citizenId: "speaker",
    events,
    reconnect: false,
    allowRespawn,
  });
  (body as unknown as { bindBot(b: unknown): void }).bindBot(bot);
  (body as unknown as { bot: unknown }).bot = bot;
  if (alive) bot.emit("spawn");
  /** A death followed by the spawn that the respawn brings. */
  const dieAndComeBack = async (wait: number) => {
    bot.emit("death");
    await vi.advanceTimersByTimeAsync(wait);
    bot.emit("spawn");
  };
  const count = (type: string) => seen.filter((event) => event.type === type).length;
  return { bot, body, dieAndComeBack, count };
}

describe("respawning", () => {
  it("is sent at once for a first and second death", async () => {
    const t = setup();
    for (let death = 1; death <= 2; death += 1) {
      t.bot.emit("death");
      expect(t.bot.respawn).toHaveBeenCalledTimes(death);
      t.bot.emit("spawn");
    }
    expect(t.body.isDeceased()).toBe(false);
  });

  it("waits longer and longer when deaths come in quick succession", async () => {
    const t = setup();
    await t.dieAndComeBack(0);
    await t.dieAndComeBack(0);
    for (const [index, wait] of [5_000, 10_000, 20_000, 30_000, 30_000].entries()) {
      t.bot.emit("death");
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(t.bot.respawn).toHaveBeenCalledTimes(2 + index);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.bot.respawn).toHaveBeenCalledTimes(3 + index);
      t.bot.emit("spawn");
    }
  });

  it("is prompt again after a quiet spell", async () => {
    const t = setup();
    for (let i = 0; i < 2; i += 1) await t.dieAndComeBack(0);
    await t.dieAndComeBack(5_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    t.bot.emit("death");
    expect(t.bot.respawn).toHaveBeenCalledTimes(4);
  });

  it("counts one death once, and reads as not spawned until back", async () => {
    const t = setup();
    t.bot.emit("spawn");
    t.bot.emit("death");
    t.bot.emit("death");
    expect(t.count("CitizenBodyDied")).toBe(1);
    expect(t.body.observe().spawned).toBe(false);
    t.bot.emit("spawn");
    expect(t.body.observe().spawned).toBe(true);
    expect(t.count("CitizenRespawned")).toBe(1);
  });

  it("is never sent when permanent death is on", async () => {
    const t = setup(false);
    t.bot.emit("death");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.bot.respawn).not.toHaveBeenCalled();
    expect(t.body.isDeceased()).toBe(true);
    expect(t.count("CitizenDied")).toBe(1);
  });

  it("treats joining onto the death screen as the old death, not a new one", () => {
    const t = setup(true, false);
    t.bot.emit("death");
    expect(t.bot.respawn).toHaveBeenCalledTimes(1);
    expect(t.count("CitizenBodyDied")).toBe(0);
  });

  it("drops a waiting respawn when the body disconnects", async () => {
    const t = setup();
    await t.dieAndComeBack(0);
    await t.dieAndComeBack(0);
    t.bot.emit("death");
    await t.body.disconnect("test");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.bot.respawn).toHaveBeenCalledTimes(2);
  });

  it("turns off Mineflayer's own automatic respawn", async () => {
    const create = vi.spyOn(mineflayer, "createBot").mockImplementation(() => {
      throw new Error("no server in tests");
    });
    const body = new MinecraftBody({
      username: "Joiner",
      config: loadConfig({}),
      reconnect: false,
    });
    await body.connect().catch(() => undefined);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ respawn: false });
  });
});
