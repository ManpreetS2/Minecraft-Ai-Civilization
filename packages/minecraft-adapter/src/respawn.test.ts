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
  return { bot, body, dieAndComeBack, count, seen };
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

/** The server's own death message, in the shape minecraft-data gives for 1.21.11. */
const deathPacket = (key: string) => ({
  playerId: 7,
  message: { type: "compound", value: { translate: { type: "string", value: key } } },
});

describe("cause of death", () => {
  const cause = (t: ReturnType<typeof setup>) => {
    const died = t.seen.find((event) => event.type === "CitizenBodyDied")!;
    return [died.payload.cause, died.payload.causeSource];
  };

  it("is what the server said", () => {
    const t = setup();
    t.bot._client.emit("death_combat_event", deathPacket("death.attack.mob"));
    t.bot.emit("death");
    expect(cause(t)).toEqual(["death.attack.mob", "server"]);
  });

  it("falls back to the danger around the body", () => {
    const t = setup();
    Object.assign(t.bot, { blockAt: () => ({ name: "lava" }) });
    t.bot.emit("death");
    expect(cause(t)).toEqual(["lava", "surroundings"]);
  });

  it.each([
    ["an unlit campfire at the feet", "campfire", "stone"],
    ["lava only underneath", "air", "lava"],
  ])("does not blame %s", (_case, feet, below) => {
    const t = setup();
    Object.assign(t.bot, {
      blockAt: (p: { y: number }) => ({ name: p.y === 64 ? feet : below }),
    });
    t.bot.emit("death");
    expect(cause(t)).toEqual(["unknown", "unknown"]);
  });

  it("is unknown when nothing shows it", () => {
    const t = setup();
    t.bot.emit("death");
    expect(cause(t)).toEqual(["unknown", "unknown"]);
  });

  it("does not reuse an old death message", async () => {
    const t = setup();
    t.bot._client.emit("death_combat_event", deathPacket("death.fell.accident.generic"));
    await vi.advanceTimersByTimeAsync(60_000);
    t.bot.emit("death");
    expect(cause(t)).toEqual(["unknown", "unknown"]);
  });

  it("is logged with a permanent death too", () => {
    const t = setup(false);
    t.bot._client.emit("death_combat_event", deathPacket("death.attack.lava"));
    t.bot.emit("death");
    const died = t.seen.find((event) => event.type === "CitizenDied")!;
    expect(died.payload.cause).toBe("death.attack.lava");
  });
});

describe("what the game showed about a death", () => {
  const facts = (t: ReturnType<typeof setup>, type = "CitizenBodyDied") => {
    const died = t.seen.filter((event) => event.type === type).at(-1)!;
    const { messageNames, healthBefore, food, lastHitBy, lastHitMsAgo } = died.payload;
    return { messageNames, healthBefore, food, lastHitBy, lastHitMsAgo };
  };
  const health = (t: ReturnType<typeof setup>, value: number, food: number) => {
    Object.assign(t.bot, { health: value, food });
    t.bot.emit("health");
  };
  /** "Speaker was slain by Zombie", as the server sends it. */
  const slain = {
    message: {
      type: "compound",
      value: {
        translate: { type: "string", value: "death.attack.mob" },
        with: {
          type: "list",
          value: {
            type: "compound",
            value: [
              { text: { type: "string", value: "Speaker" } },
              { translate: { type: "string", value: "entity.minecraft.zombie" } },
            ],
          },
        },
      },
    },
  };
  const unknown = {
    messageNames: undefined,
    healthBefore: undefined,
    food: undefined,
    lastHitBy: undefined,
    lastHitMsAgo: undefined,
  };

  it.each([true, false])("is kept with it (respawning: %s)", async (respawning) => {
    const t = setup(respawning);
    health(t, 3, 7);
    t.bot.emit("entityHurt", t.bot.entity, { name: "zombie" });
    await vi.advanceTimersByTimeAsync(400);
    t.bot._client.emit("death_combat_event", slain);
    health(t, 0, 7);
    t.bot.emit("death");
    expect(facts(t, respawning ? "CitizenBodyDied" : "CitizenDied")).toEqual({
      messageNames: "zombie",
      healthBefore: 3,
      food: 7,
      lastHitBy: "zombie",
      lastHitMsAgo: 400,
    });
  });

  it("is left out when the game showed nothing, and another body's hit is not its own", () => {
    const t = setup();
    t.bot.emit("entityHurt", { position: {} }, { name: "zombie" });
    t.bot.emit("death");
    expect(facts(t)).toEqual(unknown);
  });

  it("says the hit came from something unknown when the game named no source", () => {
    const t = setup();
    t.bot.emit("entityHurt", t.bot.entity, undefined);
    t.bot.emit("death");
    expect(facts(t)).toMatchObject({ lastHitBy: "unknown", lastHitMsAgo: 0 });
  });

  it("is not carried over to the next death", () => {
    const t = setup();
    health(t, 3, 7);
    t.bot.emit("entityHurt", t.bot.entity, { name: "zombie" });
    t.bot.emit("death");
    t.bot.emit("spawn");
    t.bot.emit("death");
    expect(facts(t)).toEqual({ ...unknown, food: 7 });
  });
});

describe("a lost respawn request", () => {
  it("is sent again a few times, then given up and logged once", async () => {
    const t = setup();
    t.bot.emit("death");
    for (const [index, wait] of [5_000, 10_000, 20_000].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(t.bot.respawn).toHaveBeenCalledTimes(1 + index);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.bot.respawn).toHaveBeenCalledTimes(2 + index);
    }
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.bot.respawn).toHaveBeenCalledTimes(4);
    const gaveUp = t.seen.filter((event) => event.payload.code === "RESPAWN_FAILED");
    expect(gaveUp).toHaveLength(1);
  });

  it("is not repeated after the connection ends", async () => {
    const t = setup();
    t.bot.emit("death");
    t.bot.emit("end", "lost");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.bot.respawn).toHaveBeenCalledTimes(1);
  });

  it("is not repeated once the citizen is back, and the recovery is logged", async () => {
    const t = setup();
    t.bot._client.emit("death_combat_event", deathPacket("death.attack.drown"));
    t.bot.emit("death");
    await vi.advanceTimersByTimeAsync(5_000);
    t.bot.emit("spawn");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.bot.respawn).toHaveBeenCalledTimes(2);
    const back = t.seen.find((event) => event.type === "CitizenRespawned")!;
    expect(back.payload).toMatchObject({
      cause: "death.attack.drown",
      respawnRequests: 2,
      deadForMs: 5_000,
    });
  });
});

it("knows the difficulty the server names, which Mineflayer looks up as a number and loses", async () => {
  const { bot, body } = setup();
  const game: { difficulty?: string } = {};
  Object.assign(bot, { game });
  (body as unknown as { bindClientTelemetry(b: unknown): void }).bindClientTelemetry(bot);
  bot._client.on("difficulty", () => delete game.difficulty);
  bot._client.emit("difficulty", { difficulty: "normal", difficultyLocked: false });
  await Promise.resolve();
  expect(game.difficulty).toBe("normal");
});
