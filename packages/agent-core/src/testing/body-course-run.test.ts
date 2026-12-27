/**
 * Runs the whole body test course against a pretend server: real stations, runner, planner, executor and skills. One
 * pretend body has hands (the crafting fixture, which moves by jumping there) and one has legs (Mineflayer's own physics
 * and the real pathfinder). Nothing is started and no network is used. It shows that the course works, not that a real
 * server answers its commands this way.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationBackend } from "@civ/minecraft-adapter";
import { createEvent, ok, type EventBus } from "@civ/shared";

const game = vi.hoisted(() => ({ spawn: undefined as unknown, Body: undefined as unknown }));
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

const adapter = await import("@civ/minecraft-adapter");
const { runBodyCourse } = await import("./body-course-run.js");
const { createMineflayerCraftFixture, createSharedCraftWorld } =
  await import("@civ/skills/testing");
const require = createRequire(import.meta.url);
const fromMineflayer = createRequire(
  createRequire(require.resolve("@civ/minecraft-adapter")).resolve("mineflayer"),
);
const { Physics, PlayerState } = fromMineflayer("prismarine-physics");
const registry = fromMineflayer("prismarine-registry")("1.21.4");
const Block = fromMineflayer("prismarine-block")(registry);

type PretendBot = EventEmitter & {
  entity: { position: Vec3; velocity: Vec3; onGround: boolean };
  health: number;
  food: number;
  time: { timeOfDay: number };
  oxygenLevel: number;
};
type Pretend = {
  bot: PretendBot;
  items: Array<{ name: string; count: number }>;
  give(name: string, count: number): void;
  empty(): void;
  end(): void;
};
type Mob = { id: number; name: string; position: Vec3; health: number };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  adapter.setNavigationBackend(adapter.createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

/** A body with Mineflayer's own movement physics. It holds nothing. */
function legs(
  nameAt: (x: number, y: number, z: number) => string,
  hurryWhile?: (at: Vec3) => boolean,
): Pretend {
  const cache = new Map<string, { name: string; block: unknown }>();
  const blockAt = (at: Vec3) => {
    const p = at.floored();
    const name = nameAt(p.x, p.y, p.z);
    const known = cache.get(p.toString());
    if (known?.name === name) return known.block;
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 1);
    block.position = p;
    cache.set(p.toString(), { name, block });
    return block;
  };
  const world = { getBlock: blockAt, raycast: () => null };
  const physics = Physics(registry, world);
  const names = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];
  const control: Record<string, boolean> = {};
  const clear = () => names.forEach((key) => (control[key] = false));
  clear();
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let loaded = false;
  let air = 300;
  const bot = Object.assign(emitter, {
    username: "BodyTest",
    version: "1.21.4",
    registry,
    world,
    blockAt,
    physics,
    entities: {},
    players: {},
    health: 20,
    food: 20,
    oxygenLevel: 20,
    time: { timeOfDay: 1_000 },
    entity: {
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      yaw: 0,
      pitch: 0,
      height: 1.8,
      eyeHeight: 1.62,
      effects: {},
      attributes: {},
    },
    inventory: { slots: [], items: () => [] },
    game: { minY: -64, height: 384, dimension: "overworld" },
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    controlState: control,
    supportFeature: (name: string) => registry.supportFeature(name),
    getControlState: (key: string) => control[key],
    setControlState: (key: string, on: boolean) => void (control[key] = on),
    clearControlStates: clear,
    async look(yaw: number, pitch: number) {
      Object.assign(bot.entity, { yaw, pitch });
    },
    async lookAt(target: Vec3) {
      const d = target.minus(bot.entity.position);
      bot.entity.yaw = Math.atan2(-d.x, -d.z);
    },
    waitForTicks: (ticks: number) => new Promise((resolve) => setTimeout(resolve, ticks * 50)),
    loadPlugin(plugin: (target: unknown) => void) {
      if (!loaded) plugin(bot);
      loaded = true;
    },
  });
  // As in the real body: up for air and ashore before anything else.
  adapter.installModernMovement(bot as never);
  adapter.installSurfaceReflex(bot as never);
  const tick = () => {
    physics.simulatePlayer(new PlayerState(bot, control), world).apply(bot);
    const head = bot.entity.position.offset(0, 1.62, 0).floored();
    // As the server does: 15 s of air, then 2 damage every second.
    air = nameAt(head.x, head.y, head.z) === "water" ? air - 1 : Math.min(300, air + 4);
    if (air <= -20) {
      air = 0;
      bot.health -= 2;
      bot.emit("pretend-hurt", "drowning");
    }
    bot.oxygenLevel = Math.max(0, Math.round(air / 15));
    bot.emit("physicsTick");
  };
  const timer = setInterval(() => {
    tick();
    // On a busy computer Mineflayer makes up for lost time: several ticks in one go, and no timer runs between them.
    for (let i = 0; i < 60 && hurryWhile?.(bot.entity.position); i++) tick();
  }, 50);
  return {
    bot: bot as unknown as PretendBot,
    items: [],
    give: () => undefined,
    empty: () => undefined,
    end: () => clearInterval(timer),
  };
}

type Course = {
  kind: "hands" | "legs";
  stations: string[];
  /** The pretend body has a raw connection to listen on. Nothing ever comes over it. */
  wire?: boolean;
  /** Where the legs run their ticks in one go. */
  hurryWhile?(at: Vec3): boolean;
  /** Give the pretend server its own answer to a command. */
  answer?(line: string, game: { die(cause: string): void; kick(): void }): string | undefined;
};

async function course(options: Course) {
  const shared = createSharedCraftWorld();
  const { blocks } = shared;
  const mobs = shared.entities as Record<string, Mob>;
  const usual = (y: number) => (y < 64 ? "stone" : "air");
  const nameAt = (x: number, y: number, z: number) => blocks.get(`${x},${y},${z}`) ?? usual(y);
  const commands: string[] = [];
  let me: Pretend | undefined;
  let events: EventBus | undefined;
  let joins = 0;
  let nav: NavigationBackend | undefined;
  const emit = (type: "CitizenBodyDied" | "CitizenRespawned" | "CitizenKicked", payload: object) =>
    events!.emit(createEvent(type, payload as never, "citizen_bodytest"));
  const die = (cause: string) => {
    const { bot } = me!;
    me!.empty();
    emit("CitizenBodyDied", { cause });
    // As with Mineflayer: nobody tells the client that the new life has full air.
    Object.assign(bot, { health: 20, food: 20, oxygenLevel: 0 });
    bot.entity.position.set(0.5, 64, 0.5);
    setTimeout(() => emit("CitizenRespawned", {}), 50);
  };
  const kick = () => {
    const gone = me!;
    me = undefined;
    gone.end();
    emit("CitizenKicked", { reason: "pretend kick" });
  };

  const hands = (): Pretend => {
    const made = createMineflayerCraftFixture({ sharedWorld: shared });
    nav = made.nav;
    const emitter = new EventEmitter();
    const items = made.items;
    Object.assign(made.bot, {
      oxygenLevel: 20,
      game: { dimension: "minecraft:overworld" },
      players: {},
      clearControlStates: () => undefined,
      setControlState: () => undefined,
      getControlState: () => false,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      emit: emitter.emit.bind(emitter),
      // With a wire the crafting code would expect the windows of a real server.
      ...(options.wire ? { _client: new EventEmitter() } : {}),
      removeListener: emitter.removeListener.bind(emitter),
      isSleeping: false,
      async sleep() {
        Object.assign(made.bot, { isSleeping: true });
        setTimeout(() => {
          Object.assign(made.bot, { isSleeping: false });
          made.bot.time.timeOfDay = 0;
          emitter.emit("wake");
        }, 100);
      },
      wake: async () => undefined,
      attack(target: Mob) {
        target.health -= 5;
        if (target.health <= 0) delete mobs[String(target.id)];
      },
    });
    return {
      bot: made.bot as unknown as PretendBot,
      items,
      give(name, count) {
        const slots = made.bot.inventory.slots;
        const slot = slots.findIndex((held, i) => i >= 9 && !held);
        const stack = {
          name,
          count,
          slot,
          type: made.bot.registry.itemsByName[name]!.id,
          metadata: null,
        };
        items.push(stack);
        slots[slot] = stack;
      },
      empty() {
        items.splice(0);
        made.bot.inventory.slots.fill(null);
      },
      end: () => undefined,
    };
  };

  game.Body = class {
    unreachable = { has: () => false, mark: () => undefined };
    constructor(o: { events: EventBus }) {
      events = o.events;
    }
    async connect() {
      joins += 1;
      me = options.kind === "hands" ? hands() : legs(nameAt, options.hurryWhile);
      const mine = me;
      mine.bot.on("pretend-hurt", (cause: string) => {
        if (mine.bot.health <= 0) die(cause);
      });
      cleanups.push(() => mine.end());
      return ok({ username: "BodyTest" }, 1);
    }
    async disconnect() {
      me?.end();
      me = undefined;
    }
    getBot() {
      return me?.bot ?? null;
    }
    isAwaitingRespawn() {
      return false;
    }
    stopPathfinding() {
      const { pathfinder } = (me?.bot ?? {}) as { pathfinder?: { setGoal(goal: null): void } };
      pathfinder?.setGoal(null);
    }
    position() {
      const { x, y, z } = me!.bot.entity.position;
      return { x, y, z };
    }
    nearbyEntities(reach = 24) {
      return Object.values(mobs)
        .filter((mob) => mob.name === "zombie")
        .map((mob) => ({
          ...mob,
          hostile: true,
          distance: mob.position.distanceTo(me!.bot.entity.position),
        }))
        .filter((mob) => mob.distance <= reach);
    }
    nearbyPlayers() {
      return [];
    }
    trackEntity() {}
    clearTrackedEntity() {}
    observe() {
      const { bot, items } = me!;
      return {
        username: "BodyTest",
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
  };

  const answer = (line: string): string => {
    commands.push(line);
    const own = options.answer?.(line, { die, kick });
    if (own !== undefined) return own;
    const words = line.split(" ");
    const bare = (word: string) => word.replace("minecraft:", "").replace(/\[.*/, "");
    const { bot, items } = me!;
    switch (words[0]) {
      case "fill": {
        const [x1, y1, z1, x2, y2, z2] = words.slice(1, 7).map(Number) as number[];
        const block = bare(words[7]!);
        for (let y = y1!; y <= y2!; y++)
          for (let x = x1!; x <= x2!; x++)
            for (let z = z1!; z <= z2!; z++)
              if (block === usual(y)) blocks.delete(`${x},${y},${z}`);
              else blocks.set(`${x},${y},${z}`, block);
        return "Successfully filled 9 block(s)";
      }
      case "tp":
        bot.entity.position.set(Number(words[2]), Number(words[3]), Number(words[4]));
        bot.entity.velocity?.set(0, 0, 0);
        return "Teleported BodyTest to there";
      case "time":
        bot.time.timeOfDay = words[2] === "day" ? 1_000 : Number(words[2]);
        return `Set the time to ${bot.time.timeOfDay}`;
      case "effect":
        if (words[1] === "clear") return "Removed every effect from BodyTest";
        if (words[3] === "minecraft:instant_health") bot.health = 20;
        if (words[3] === "minecraft:saturation") bot.food = 20;
        if (words[3] === "minecraft:hunger") bot.food = 10;
        return "Applied effect to BodyTest";
      case "give":
        me!.give(bare(words[2]!), Number(words[3]));
        return `Gave ${words[3]} [thing] to BodyTest`;
      case "clear": {
        if (words.length === 2) {
          me!.empty();
          return "Removed 1 item(s) from player BodyTest";
        }
        const name = bare(words[2]!);
        const n = items.filter((i) => i.name === name).reduce((sum, i) => sum + i.count, 0);
        return n
          ? `Found ${n} matching item(s) on player BodyTest`
          : "No items were found on player BodyTest";
      }
      case "data": {
        const { x, y, z } = bot.entity.position;
        return `BodyTest has the following entity data: [${x}d, ${y}d, ${z}d]`;
      }
      case "execute": {
        const found =
          words[2] === "block"
            ? nameAt(Number(words[3]), Number(words[4]), Number(words[5])) === bare(words[6]!)
            : Object.keys(mobs).length > 0;
        return found ? "Test passed" : "Test failed";
      }
      case "summon":
        mobs["900"] = {
          id: 900,
          name: "zombie",
          type: "hostile",
          position: new Vec3(Number(words[2]) + 0.5, Number(words[3]), Number(words[4]) + 0.5),
          health: 20,
          metadata: [],
        } as Mob;
        return "Summoned new Zombie";
      case "damage":
        bot.health -= 1;
        // The hit comes from z - 1.5. As the server does: half the old speed, 0.4 away and 0.4 up.
        bot.entity.velocity.set(bot.entity.velocity.x / 2, 0.4, bot.entity.velocity.z / 2 + 0.4);
        return "Applied 1.0 damage to BodyTest";
      case "kill":
        if (words[1] === "BodyTest") die("kill command");
        return "Killed BodyTest";
      case "difficulty":
        return "The difficulty has been set to Easy";
      case "forceload":
        return "Marked 12 chunks";
      default:
        return "Set the weather to clear";
    }
  };

  const written: string[] = [];
  game.spawn = () => {
    const java = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), {
        write(text: string) {
          const line = text.trim();
          written.push(line);
          if (line === "stop") {
            java.exitCode = 0;
            return void java.emit("exit", 0);
          }
          const reply = answer(line);
          setTimeout(() => java.stdout.emit("data", Buffer.from(`[INFO]: ${reply}\n`)), 1);
        },
      }),
    });
    setTimeout(() => java.stdout.emit("data", Buffer.from("Done (1.0s)!\n")), 1);
    return java;
  };
  if (options.kind === "hands") {
    const backend = { name: "pretend" } as NavigationBackend;
    for (const key of [
      "navigateToPosition",
      "navigateNear",
      "navigateToInteractWithBlock",
      "navigateToPlaceBlock",
      "followEntity",
      "escapeFrom",
      "stepIntoCell",
      "probeReachability",
      "stop",
    ] as const)
      Object.assign(backend, {
        [key]: (...args: unknown[]) => Reflect.apply(nav![key] as never, nav, args),
      });
    adapter.setNavigationBackend(backend);
  }

  const dir = mkdtempSync(join(tmpdir(), "civ-body-course-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "server"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const result = join(dir, "out", "result.md");
  const code = await runBodyCourse({
    dir,
    port: 0,
    result,
    commit: "abc1234",
    stations: options.stations,
  });
  const page = readFileSync(result, "utf8");
  const table = Object.fromEntries(
    [
      ...page.matchAll(/^\| \d+ \| (\w+) \| [^|]* \| \**([\w ]+?)\** \| [^|]* \| ([^|]*) \|$/gm),
    ].map(([, name, status, reason]) => [name, `${status}: ${reason}`]),
  );
  return { code, page, table, commands, joins: () => joins, written, dir };
}

describe("the body test course against a pretend server", () => {
  it("runs the hand stations with the production skills and checks them with the server", async () => {
    const stations = [
      "hand_craft",
      "table_craft",
      "place",
      "chest",
      "eat",
      "bed",
      "fight",
      "death",
    ];
    const { code, table, written, dir, page } = await course({ kind: "hands", stations });
    expect(table).toEqual({
      hand_craft: "passed: 20 of 20; server counts 0 logs, 20 planks, 40 sticks",
      table_craft: "passed: crafted",
      place: "passed: 4 of 4",
      chest: "passed: 5 in, 3 out",
      eat: expect.stringMatching(/^passed: food 10 to 1\d$/),
      bed: "passed: slept until morning",
      fight: expect.stringMatching(/^passed: won in \d+ swings/),
      death: "passed: respawned, arrived",
    });
    expect(code).toBe(0);
    expect(page).toContain("8 passed, 0 failed, 0 not reached. Commit abc1234");
    expect(written.at(-1)).toBe("stop");
    expect(existsSync(join(dir, "out", "result.log"))).toBe(true);
  }, 120_000);

  it("mines the three stones of their station as a citizen does", async () => {
    const { table } = await course({ kind: "hands", stations: ["stone"], wire: true });
    expect(table.stone).toBe(
      "passed: event 2001 came for 0 of 3 stones gone; 3 reported as his own; server counts 3 cobblestone",
    );
  }, 60_000);

  it("asks only about its own zombie, and says when that one still lives", async () => {
    // On the real server there can be others far below the course, in the dark under its ground.
    const others = await course({
      kind: "hands",
      stations: ["fight"],
      answer: (line) =>
        line.startsWith("execute if entity") && !line.includes("tag=")
          ? "Test passed, count: 1"
          : undefined,
    });
    expect(others.table.fight).toMatch(/^passed: won in \d+ swings/);
    expect(others.commands.find((line) => line.startsWith("summon"))).toContain(
      'Tags:["course_fight"]',
    );

    const alive = await course({
      kind: "hands",
      stations: ["fight"],
      answer(line) {
        if (line.startsWith("execute if entity")) return "Test passed, count: 1";
        if (line.startsWith("data get entity @e"))
          return "Zombie has the following entity data: 12.5f";
        return undefined;
      },
    });
    expect(alive.table.fight).toBe(
      "failed: says it won, but the server has its zombie alive with 12.5 health",
    );
  }, 120_000);

  it("goes on after a death, a lost connection and a wrong claim, and tells what happened", async () => {
    let gave = 0;
    const { code, table, page, joins, written } = await course({
      kind: "hands",
      stations: ["table_craft", "place", "chest", "plant"],
      answer(line, { die, kick }) {
        if (line.startsWith("give")) gave += 1;
        // The first gift kills, the second ends the connection, and the server still counts what went into the chest.
        if (line.startsWith("give") && gave === 1) {
          die("drowned");
          return "Gave 4 [Cobblestone] to BodyTest";
        }
        if (line.startsWith("give") && gave === 2) {
          kick();
          return "Gave 5 [Cobblestone] to BodyTest";
        }
        if (line.includes("cobblestone 0")) return "Found 5 matching item(s) on player BodyTest";
        return undefined;
      },
    });
    expect(code).toBe(1);
    expect(table).toEqual({
      table_craft: "failed: died: drowned",
      place: "failed: lost its connection: pretend kick",
      chest: "failed: says it put all in, the server counts 5 still held",
      plant: expect.stringMatching(/^failed: plant: /),
    });
    expect(joins()).toBe(3);
    expect(page).toMatch(
      /\*\*table_craft\*\*: died: drowned\n\n```text\nlowest air 20, lowest health 20/,
    );
    expect(page).toMatch(/position \d+\.\d\d,64\.00,0\.50 air 20 health 20 food 20/);
    expect(page).toMatch(/terrain y\+3:.*key\[/);
    expect(written.at(-1)).toBe("stop");
  }, 120_000);

  it("walks with the real pathfinder and physics, and sees a refused drop as a pass", async () => {
    const stations = (process.env.COURSE_TRY ?? "walk,ditch,unsafe_drop,pond").split(",");
    const { table, page } = await course({ kind: "legs", stations });
    if (process.env.COURSE_TRY) process.stdout.write(page);
    else
      expect(table).toEqual({
        walk: "passed: arrived, sprinted",
        ditch: expect.stringMatching(/^passed: arrived, (jumped over|stepped through) it$/),
        unsafe_drop: expect.stringMatching(/^passed: stayed on the ledge/),
        pond: expect.stringMatching(/^passed: arrived/),
      });
  }, 900_000);

  it("sees the body cross the ditch also when no timer runs in the meantime", async () => {
    const { table } = await course({
      kind: "legs",
      stations: ["ditch"],
      hurryWhile: ({ x }) => x > 5 && x < 6,
    });
    expect(table.ditch).toMatch(/^passed: arrived, (jumped over|stepped through) it$/);
  }, 60_000);

  it("does not pass the ditch when the body walks across as if there were none", async () => {
    // The body's own world has no ditch, and the server says that it is there.
    const { table } = await course({
      kind: "legs",
      stations: ["ditch"],
      answer: (line) =>
        line.startsWith("fill 5 63 ")
          ? "Successfully filled 41 block(s)"
          : line.startsWith("execute if block 5 63 ")
            ? "Test passed"
            : undefined,
    });
    expect(table.ditch).toBe(
      "failed: arrived, but was not seen to jump over the ditch or step through it",
    );
  }, 60_000);

  it("does not pass the ditch when the body only turns up behind it", async () => {
    // The pretend body with hands is put at its goal without a step.
    const { table } = await course({ kind: "hands", stations: ["ditch"] });
    expect(table.ditch).toBe(
      "failed: arrived, but was not seen to jump over the ditch or step through it",
    );
  }, 60_000);

  it("is pushed aside twice and still arrives", async () => {
    const { table } = await course({ kind: "legs", stations: ["pushed"] });
    expect(table.pushed).toBe("passed: arrived, pushed aside twice");
  }, 60_000);

  it("does not pass when the server confirms the hits and the body does not move from them", async () => {
    const { table } = await course({
      kind: "legs",
      stations: ["pushed"],
      answer: (line) => (line.startsWith("damage ") ? "Applied 1.0 damage to BodyTest" : undefined),
    });
    expect(table.pushed).toMatch(
      /^failed: arrived, but the hits moved the body only 0\.\d and 0\.\d blocks aside$/,
    );
  }, 60_000);

  it("starts nothing when another program has the port", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => other.close());
    const spawned = vi.fn();
    game.spawn = spawned;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), "civ-body-course-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const result = join(dir, "result.md");
    const { port } = other.address() as AddressInfo;
    const code = await runBodyCourse({ dir, port, result, commit: "abc1234", stations: ["walk"] });
    expect(code).toBe(2);
    expect(spawned).not.toHaveBeenCalled();
    expect(readFileSync(result, "utf8")).toContain("is in use by another program");
  });
});
