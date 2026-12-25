/**
 * Runs the Paper smoke fixture itself (scripts/smoke/gate-a-fixture.ts.txt) from start to end against a pretend server and
 * pretend bodies. Real fixture, planner, executor, skills and database. Nothing is started and no network is used. It shows
 * that the script works and which code it reaches, not that a real server answers its commands this way.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationBackend } from "@civ/minecraft-adapter";
import { createEvent, fail, ok, type EventBus } from "@civ/shared";

type Pos = { x: number; y: number; z: number; clone(): Pos; offset(...by: number[]): Pos };
type Item = { name: string; type: number; count: number; slot: number };
type Mob = { id: number; name: string; type: string; position: Pos; health: number };
type Fx = {
  bot: EventEmitter & {
    entity: { position: Pos };
    entities: Record<string, unknown>;
    health: number;
    food: number;
    time: { timeOfDay: number };
    isSleeping: boolean;
    inventory: { slots: Array<Item | null> };
    registry: { itemsByName: Record<string, { id: number }> };
  };
  nav: NavigationBackend;
  items: Item[];
  stats: { placed: unknown[] };
};
type World = {
  blocks: Map<string, string>;
  entities: Record<string, unknown>;
  dropped: unknown[];
};

/** Shared with the mocked modules. */
const game = vi.hoisted(() => ({
  fx: new Map<string, unknown>(),
  spawn: undefined as unknown,
  Body: undefined as unknown,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => (game.spawn as (...a: unknown[]) => unknown)(...args),
}));
vi.mock("@civ/minecraft-adapter", async (original) => ({
  ...(await original<typeof import("@civ/minecraft-adapter")>()),
  MinecraftBody: class {
    constructor(options: unknown) {
      return new (game.Body as new (o: unknown) => object)(options);
    }
  },
}));

const read = (path: string) => fileURLToPath(new URL(path, import.meta.url)).replace(/\\/g, "/");
const COPY = read("./zz-gate-a-fixture.offline-test.tmp.ts");
let dir = "";
afterEach(() => {
  rmSync(COPY, { force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function runFixture(options: { zombieKills?: boolean } = {}) {
  const adapter = await import("@civ/minecraft-adapter");
  // By path, as the demo rehearsal does: this package does not depend on @civ/skills.
  const { createMineflayerCraftFixture, createSharedCraftWorld } = (await import(
    /* @vite-ignore */ read("../../../packages/skills/src/testing/mineflayer-craft-fixture.ts")
  )) as {
    createSharedCraftWorld(): World;
    createMineflayerCraftFixture(options: unknown): Fx;
  };
  const world = createSharedCraftWorld();
  const fx = new Map<string, Fx>();
  const buses = new Map<string, EventBus>();
  const commands: string[] = [];
  let mobId = 5_000;
  let difficulty = "easy";
  let hungry: string | undefined;
  /** What a server does by itself. One turn is about a second of the shortened run. */
  let sunset = false;
  const live = () => {
    for (const [name, { bot }] of fx) {
      if (difficulty === "peaceful") {
        bot.food = Math.min(20, bot.food + 1);
        bot.health = Math.min(20, bot.health + 1);
      } else if (hungry === name) bot.food = Math.max(0, bot.food - 1);
    }
  };
  /** Seen each time a citizen looks around, so that it does not depend on how fast the test runs. */
  const evening = () => {
    const atlas = fx.get("Atlas")!;
    // Evening comes during the build. A night at easy brings a zombie that a builder can only run from.
    if (!sunset && atlas.stats.placed.length >= 15) {
      sunset = true;
      for (const { bot } of fx.values()) bot.time.timeOfDay = 11_900;
    }
    const night = atlas.bot.time.timeOfDay >= 11_900;
    if (night && difficulty !== "peaceful" && atlas.stats.placed.length >= 25)
      world.entities["1"] = {
        id: 1,
        name: "zombie",
        type: "hostile",
        position: atlas.bot.entity.position.clone().offset(3, 0, 0),
        health: 20,
        metadata: [],
      };
  };
  const living = setInterval(live, 5);

  const give = (name: string, item: string, count: number) => {
    const { bot, items } = fx.get(name)!;
    const slot = bot.inventory.slots.findIndex((held, i) => i >= 9 && i <= 44 && !held);
    const stack = { name: item, type: bot.registry.itemsByName[item]!.id, count, slot };
    items.push(stack);
    bot.inventory.slots[slot] = stack;
  };
  const die = (name: string, cause: string) => {
    const { bot, items } = fx.get(name)!;
    const id = `citizen_${name.toLowerCase()}`;
    items.splice(0);
    bot.inventory.slots.fill(null);
    bot.health = 20;
    bot.food = 20;
    buses.get(name)!.emit(createEvent("CitizenBodyDied", { cause }, id));
    setTimeout(() => buses.get(name)!.emit(createEvent("CitizenRespawned", {}, id)), 50);
  };

  const connectBody = class {
    connected = false;
    unreachable = { has: () => false, mark: () => undefined };
    readonly name: string;
    constructor(options: { username: string; events: EventBus }) {
      this.name = options.username;
      buses.set(this.name, options.events);
    }
    get mine() {
      return fx.get(this.name)!;
    }
    async connect() {
      const made = createMineflayerCraftFixture({
        sharedWorld: world,
        pickupDelayMs: 500,
        start: { x: this.name === "Atlas" ? 0.5 : 6.5, y: 64, z: 0.5 },
        // Wood in hand keeps the test short; gathering for a shelter is tested in solo-ownership.test.ts.
        inventory: [{ name: "oak_log", count: 30 }],
        trees: Array.from({ length: 24 }, (_, i) => ({
          x: (i % 8) * 3 - 10,
          z: (this.name === "Atlas" ? -12 : -18) - Math.floor(i / 8) * 3,
          height: 1,
        })),
      });
      const emitter = new EventEmitter();
      Object.assign(made.bot, {
        game: { dimension: "minecraft:overworld" },
        player: { ping: 5 },
        players: {},
        isSleeping: false,
        on: emitter.on.bind(emitter),
        once: emitter.once.bind(emitter),
        emit: emitter.emit.bind(emitter),
        removeListener: emitter.removeListener.bind(emitter),
        sleep: async () => {
          made.bot.isSleeping = true;
          // The night passes once everyone has been in bed together for 100 ticks.
          if (![...fx.values()].every((f) => f.bot.isSleeping)) return;
          setTimeout(() => {
            if (![...fx.values()].every((f) => f.bot.isSleeping)) return;
            for (const { bot } of fx.values()) {
              bot.time.timeOfDay = 0;
              bot.isSleeping = false;
              bot.emit("wake");
            }
          }, 5_000);
        },
        wake: async () => {
          made.bot.isSleeping = false;
        },
        attack: (target: Mob) => {
          if (options.zombieKills && target.name === "zombie") {
            target.health = 0;
            delete world.entities[String(target.id)];
            return die(this.name, "zombie");
          }
          target.health -= 5;
          // It hits back.
          if (target.name === "zombie") made.bot.health -= 2;
          if (target.health > 0) return;
          delete world.entities[String(target.id)];
          if (target.name !== "cow") return;
          // Meat falls to the ground, and cannot be picked up at once.
          const id = mobId++;
          const drop = {
            id,
            name: "item",
            type: "other",
            objectType: "Item",
            position: target.position,
            item: { name: "beef", count: 2 },
            since: Date.now(),
            getDroppedItem: () => ({ name: "beef", count: drop.item.count }),
          };
          world.dropped.push(drop);
          world.entities[String(id)] = drop;
        },
      });
      fx.set(this.name, made);
      this.connected = true;
      return ok({}, 1);
    }
    getBot() {
      return this.mine.bot;
    }
    position() {
      const { x, y, z } = this.mine.bot.entity.position;
      return { x, y, z };
    }
    nearbyEntities(reach = 24) {
      const at = this.mine.bot.entity.position;
      return (Object.values(world.entities) as Mob[])
        .filter((e) => e.type !== "other" && e.health > 0)
        .map((e) => ({
          ...e,
          hostile: e.name === "zombie",
          distance: Math.hypot(e.position.x - at.x, e.position.z - at.z),
        }))
        .filter((e) => e.distance <= reach)
        .sort((a, b) => a.distance - b.distance);
    }
    nearbyPlayers() {
      return [];
    }
    trackEntity() {}
    clearTrackedEntity() {}
    observe() {
      if (this.name === "Atlas") evening();
      const { bot, items } = this.mine;
      return {
        username: this.name,
        connected: true,
        spawned: true,
        health: bot.health,
        food: bot.food,
        position: this.position(),
        inventory: items.map(({ name, count }) => ({ name, count })),
        players: [],
        nearby: this.nearbyEntities(),
      };
    }
    async disconnect() {
      this.connected = false;
    }
  };
  game.Body = connectBody;

  const backend = { name: "smoke-world" } as NavigationBackend;
  for (const key of [
    "navigateToPosition",
    "navigateNear",
    "navigateToInteractWithBlock",
    "navigateToPlaceBlock",
    "followEntity",
    "escapeFrom",
    "probeReachability",
    "stop",
  ] as const)
    Object.assign(backend, {
      [key]: (bot: unknown, ...args: unknown[]) => {
        const mine = [...fx.values()].find((f) => f.bot === bot)!;
        return mine
          ? Reflect.apply(mine.nav[key] as never, mine.nav, [bot, ...args])
          : fail("NOT_CONNECTED", "no such body", 0);
      },
    });
  adapter.setNavigationBackend(backend);

  /** What the server console prints for one command. */
  const answer = (line: string): string => {
    commands.push(line);
    const [, anchor, rest] = /^execute at (\w+) run (.+)$/.exec(line) ?? [undefined, "Atlas", line];
    const at = fx.get(anchor!)?.bot.entity.position;
    const rel = (text: string, base: number) => Math.floor(base) + Number(text.slice(1) || 0);
    const words = rest!.split(" ");
    if (line === "seed") return "Seed: [42]";
    if (line === "mspt") return "Server tick times\n1.0/0.5/2.0, 1.0/0.5/2.0, 1.0/0.5/2.0";
    if (words[0] === "locate")
      return "The nearest minecraft:forest is at [0, ~, 0] (3 blocks away)";
    if (words[0] === "spreadplayers") return "Spread 2 players around 0.0, 0.0";
    if (words[0] === "difficulty") {
      difficulty = words[1]!;
      if (words[1] === "peaceful")
        for (const e of Object.values(world.entities) as Mob[])
          if (e.name === "zombie") delete world.entities[String(e.id)];
      return `The difficulty has been set to ${words[1] === "easy" ? "Easy" : "Peaceful"}`;
    }
    if (words[0] === "time") {
      const time = words[2] === "day" ? 1_000 : Number(words[2]);
      for (const { bot } of fx.values()) bot.time.timeOfDay = time;
      return `Set the time to ${time}`;
    }
    if (words[0] === "fill") {
      const [x1, y1, z1, x2, y2, z2] = words
        .slice(1, 7)
        .map((w, i) => rel(w, [at!.x, at!.y, at!.z][i % 3]!)) as number[];
      for (let x = x1!; x <= x2!; x++)
        for (let y = y1!; y <= y2!; y++)
          for (let z = z1!; z <= z2!; z++)
            world.blocks.set(`${x},${y},${z}`, words[7]!.replace("minecraft:", ""));
      return "Successfully filled 99 block(s)";
    }
    if (words[0] === "tp") {
      Object.assign(fx.get(words[1]!)!.bot.entity.position, {
        x: rel(words[2]!, at!.x) + 0.5,
        z: rel(words[4]!, at!.z) + 0.5,
      });
      return `Teleported ${words[1]}`;
    }
    if (words[0] === "give") {
      give(words[1]!, words[2]!.replace("minecraft:", ""), 1);
      return `Gave 1 [${words[2]}] to ${words[1]}`;
    }
    if (words[0] === "summon") {
      const name = words[1]!.replace("minecraft:", "");
      // Peaceful removes a zombie at once, and daylight burns one without a helmet.
      const gone =
        name === "zombie" && (difficulty === "peaceful" || !rest!.includes("iron_helmet"));
      const id = mobId++;
      if (!gone)
        world.entities[String(id)] = {
          id,
          name,
          type: name === "cow" ? "animal" : "hostile",
          position: at!.clone().offset(Number(words[2]!.slice(1)), 0, 0),
          health: name === "cow" ? 10 : 20,
          metadata: [],
        };
      return `Summoned new ${name === "cow" ? "Cow" : "Zombie"}`;
    }
    if (words[0] === "effect") {
      if (words[1] === "clear") hungry = undefined;
      else if (words[3] === "minecraft:hunger") hungry = words[2];
      else fx.get(words[2]!)!.bot.health = 20;
      return words[1] === "give" ? "Applied effect" : "Removed every effect";
    }
    if (words[0] === "execute")
      return (Object.values(world.entities) as Mob[]).some((e) => e.name === "zombie")
        ? "Test passed, count: 1"
        : "Test failed";
    if (words[0] === "data") {
      const { x, y, z } = fx.get(words[3]!)!.bot.entity.position;
      return `${words[3]} has the following entity data: [${x}d, ${y}d, ${z}d]`;
    }
    if (words[0] === "kill") {
      die(words[1]!, "kill command");
      return `Killed ${words[1]}`;
    }
    return "Unknown or incomplete command";
  };
  game.spawn = () => {
    const java = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => undefined,
      stdin: {
        write: (text: string) => {
          const line = text.trim();
          if (line === "stop") return void (java.exitCode = 0);
          const reply = answer(line);
          setTimeout(() => java.stdout.emit("data", Buffer.from(`[INFO]: ${reply}\n`)), 1);
        },
      },
    });
    setTimeout(() => java.stdout.emit("data", Buffer.from("Done (1.0s)!\n")), 1);
    return java;
  };

  dir = mkdtempSync(join(tmpdir(), "civ-smoke-fixture-"));
  vi.stubEnv("SMOKE_DIR", dir);
  vi.stubEnv("DATABASE_PATH", join(dir, "smoke.sqlite"));
  const source = readFileSync(read("../../../scripts/smoke/gate-a-fixture.ts.txt"), "utf8");
  // Only the fixture's own waiting is shortened.
  const quick = source.replace("setTimeout(r, ms)", "setTimeout(r, Math.min(ms, 5))");
  expect(quick).not.toBe(source);
  writeFileSync(COPY, quick);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const exit = new Promise<number>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation(((code: number) => resolve(code)) as never);
  });
  await import(/* @vite-ignore */ COPY);
  const code = await exit;
  clearInterval(living);
  const rows = readFileSync(join(dir, "fixture-events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; data: Record<string, unknown> });
  const of = (kind: string) => rows.filter((row) => row.kind === kind).map((row) => row.data);
  adapter.setNavigationBackend(adapter.createNavigationBackend("pathfinder"));
  return { code, of, commands };
}

describe("the Paper smoke fixture, offline", () => {
  it("builds with the scoped builder, checks its blocks, and reaches every step as the demo would", async () => {
    const { code, of } = await runFixture();
    expect(of("fatal")).toEqual([]);
    expect(code).toBe(0);
    expect(of("verify_blocks")).toEqual([
      expect.objectContaining({ builder: "scoped", expected: 46, match: 46, sampleMissing: [] }),
    ]);
    expect(of("smoke_step").map((s) => `${s.step}: ${s.status}`)).toEqual([
      "1 connect and setup: passed",
      "2 build the shelter: passed",
      "3 craft side by side: passed",
      "4 food: passed",
      "5 sleep: passed",
      "6 combat: passed",
      "7 death and respawn: passed",
    ]);
    const actions = new Set(of("step").map((s) => `${s.source} ${s.action}`));
    for (const chosen of [
      "mineBlock",
      "buildShelter",
      "craftItem",
      "gatherFood",
      "eatFood",
      "sleepInBed",
      "attack",
      "wander",
    ])
      expect(actions).toContain(`llm ${chosen}`);
    expect(of("death")).toEqual([
      { citizen: "citizen_bravo", planned: true, cause: "kill command" },
    ]);
    // What #114 and #115 ask for.
    expect(of("diag").length).toBeGreaterThan(5);
    expect(of("step")[0]).toHaveProperty("before.inv");
    expect(of("setup_command").map((c) => c.command)).toEqual(
      expect.arrayContaining(["seed", "mspt"]),
    );
  }, 300_000);

  it("reports a citizen killed by the zombie as a failed step and an unplanned death", async () => {
    const { of } = await runFixture({ zombieKills: true });
    const combat = of("smoke_step").find((s) => s.step === "6 combat");
    expect(combat).toMatchObject({ status: "failed" });
    expect(combat!.detail).toMatch(/a citizen died: citizen_atlas \(zombie\)/);
    expect(of("death")[0]).toEqual({ citizen: "citizen_atlas", planned: false, cause: "zombie" });
  }, 300_000);
});
