/**
 * Offline demo rehearsal. Skipped unless REHEARSAL=1.
 *
 * The real demo path (runDemo: prepare, registry, paid gate, real Claude SDK transport, manager, run record, report)
 * with real MinecraftBody instances over a simulated world. Both model providers are fakes and nothing reaches a
 * network. The stand-in picks at random among the offered goals. It asserts little: it writes what happened to
 * <REHEARSAL_OUT>/summary.json, run-report.txt and console.log for a person to read.
 *
 * REHEARSAL_TICKS (default 120), REHEARSAL_PACE_MS (tick length, 500), REHEARSAL_COOLDOWN_S (decision cooldown, 1),
 * REHEARSAL_SEED (1), REHEARSAL_OUT (a new temp folder). The demo itself: 2400 ticks, 1500 ms, 60 s.
 * REHEARSAL_CLOCK=fast jumps from one timer to the next, and REHEARSAL_DAYS (2) is how many days the ticks spread
 * over. Several days: 4000 ticks, 1500 ms, 60 s, 5 days, fast, takes about two minutes.
 *
 * REHEARSAL_START="x,z,time" starts the citizens on ordinary land away from the usual, replenished start.
 *
 * REHEARSAL_DIFFICULTY=easy gives zombies the health and blows they have in the game on easy, and a
 * citizen's blows need the time to recharge that they need there.
 *
 * REHEARSAL_DEMO: the demo file to run (default demo/demo.example.json; demo/demo-solo.example.json for one citizen).
 *
 * The pretend land has what those choices need (trees, grass, ponds, stone, bushes, animals), walking takes as long as
 * in the game. Nothing is given to a citizen. Zombies come at night from 24 blocks away and burn by day; blocks and
 * closed doors stop them, and they cannot hit through a wall. A citizen asleep in a bed skips to the morning, and comes
 * back to life there. REHEARSAL_ZOMBIES=always|none is a diagnostic.
 *
 * REHEARSAL_CHOOSER=sensible replaces the random picks with a fixed order of needs, read only from the prompt and the
 * goals offered, so that a run gets through a whole day. It says nothing about what a model would choose, and must
 * never become citizen behaviour or advice in the prompt.
 *
 * REHEARSAL_CHOOSER=social is the same, and once nothing is urgent it also talks, gives a spare item to a citizen in
 * sight, invites, and takes up every invitation (leaving its own group for it). Also only from its own prompt.
 *
 * REHEARSAL_GROUP_BUILDINGS=1 turns on groupBuildings in the demo file. Under `sensible` and `social` one citizen of
 * each pair then builds for its group after its own shelter, and the other builds none and uses its group's chest.
 *
 * REHEARSAL_PAID_REQUESTS (default a million) is the approved number of model requests for the whole run.
 *
 * REHEARSAL_EXCLUDE (comma-separated goals, default none) is a diagnostic only: it removes goals from what the
 * stand-in picks, to reach code that random play rarely reaches. A run using it is not a rehearsal result.
 *
 * REHEARSAL_SCRIPT: a JSON file (see Script) that names each citizen's choices, to try one action at a time on the
 * same path. No deaths, failing models or zombies unless the script asks. Also not a rehearsal result.
 */
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runReport, type AgentManager } from "@civ/agent-core";
import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
import {
  createNavigationBackend,
  MinecraftBody,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { createEvent, fail, ok, resolveFromRoot, type SimEvent } from "@civ/shared";
import { readFileSync } from "node:fs";
import type { ProcessLike } from "../signals.js";
import { parseDemoConfig } from "./config.js";
import { runDemo } from "./run-demo.js";

type Pos = {
  x: number;
  y: number;
  z: number;
  distanceTo(other: Pos): number;
  offset(x: number, y: number, z: number): Pos;
  constructor: new (x: number, y: number, z: number) => Pos;
};
type Stack = { name: string; type: number; count: number; slot: number; metadata: null };
type Entity = {
  id: number;
  name: string;
  type: string;
  position: Pos;
  height: number;
  width: number;
  health?: number;
  username?: string;
};
type Block = { name: string; position: Pos };
type Bot = EventEmitter & {
  entity: Entity & { eyeHeight: number; onGround: boolean };
  entities: Record<string, unknown>;
  players: Record<string, unknown>;
  time: { timeOfDay: number; age?: number };
  health: number;
  food: number;
  heldItem: Stack | null;
  isSleeping?: boolean;
  registry: { itemsByName: Record<string, { id: number; name: string }> };
  inventory: { items(): Stack[]; slots: Array<Stack | null> };
  blockAt(position: Pos): Block;
  findBlocks(opts: { matching: unknown; maxDistance?: number; count?: number }): Pos[];
  activateBlock(block: Block): Promise<void>;
  [key: string]: unknown;
};
type Fixture = {
  bot: Bot;
  ctx: unknown;
  nav: NavigationBackend;
  items: Stack[];
  stats: { placed: Array<{ name: string }>; digs: string[] };
  dropped: Array<{ id: number; position: Pos; item: { name: string; count: number } }>;
};
type World = {
  blocks: Map<string, string>;
  dropped: unknown[];
  chests: Map<string, Record<string, number>>;
  entities: Record<string, unknown>;
  nextEntityId: number;
};
type Fixtures = {
  createSharedCraftWorld(): World;
  createMineflayerCraftFixture(options: unknown): Fixture;
};

/** One choice, repeated until it has succeeded `times` (1), `until` that event was seen, or `tries` (12) were made. */
type Step = {
  goal: string;
  target?: string;
  resource?: string;
  count?: number;
  times?: number;
  until?: string;
  /** Repeat until the citizen holds this many of the item. */
  holds?: [item: string, count: number];
  tries?: number;
};
type Script = {
  start?: Record<string, { items?: Record<string, number>; at?: [number, number]; food?: number }>;
  timeOfDay?: number;
  /** Minecraft days the run lasts (2). */
  days?: number;
  zombies?: boolean;
  animals?: Array<[name: string, x: number, z: number]>;
  blocks?: Array<[name: string, x: number, y: number, z: number]>;
  steps: Record<string, Step[]>;
};
const SCRIPT: Script | undefined = process.env.REHEARSAL_SCRIPT
  ? (JSON.parse(readFileSync(process.env.REHEARSAL_SCRIPT, "utf8")) as Script)
  : undefined;

const FILE = resolveFromRoot(process.env.REHEARSAL_DEMO ?? "demo/demo.example.json");
const EXAMPLE = JSON.parse(readFileSync(FILE, "utf8")) as {
  communities: Array<{ id: string; memberIds: string[] }>;
  citizens: Array<{
    citizenId: string;
    citizenName: string;
    family: string;
    credential: { env: string };
  }>;
};
const keyOf = (c: (typeof EXAMPLE.citizens)[number]) =>
  `${c.family === "claude" ? "sk-ant-api03-" : ""}synthetic-${c.citizenId}`;
const env = Object.fromEntries(EXAMPLE.citizens.map((c) => [c.credential.env, keyOf(c)]));
const BY_KEY = Object.fromEntries(EXAMPLE.citizens.map((c) => [keyOf(c), c.citizenId]));
const NAMES = Object.fromEntries(EXAMPLE.citizens.map((c) => [c.citizenId, c.citizenName]));
const IDS = Object.keys(NAMES);
/** Whose model calls fail for a while. */
const FAILING = NAMES["citizen_theo"] ? "citizen_theo" : IDS[0]!;
const START_X: Record<string, number> = {
  citizen_atlas: 0,
  citizen_maya: 6,
  citizen_theo: 30,
  citizen_ava: 36,
};
/**
 * REHEARSAL_START="x,z" or "x,z,time": everybody begins that far from the usual start (and at that time of day), on
 * ordinary land, where nothing grows back and no animals are added.
 */
const [SHIFT_X = 0, SHIFT_Z = 0, FIRST_TIME = 1000] = (process.env.REHEARSAL_START ?? "")
  .split(",")
  .filter(Boolean)
  .map(Number);
const startOf = (id: string) => ({ x: START_X[id]! + SHIFT_X + 0.5, y: 64, z: SHIFT_Z + 0.5 });
/** REHEARSAL_DIFFICULTY=easy: zombies hit and last as in the game on easy, where the default ones only scratch. */
const EASY = process.env.REHEARSAL_DIFFICULTY === "easy";
/** Damage and swings a second of what a citizen may hit with, as in Java Edition. */
const weapon = (held = ""): [damage: number, speed: number] => {
  const [, material = "", tool = ""] = /^(\w+?)_(sword|axe|pickaxe)$/.exec(held) ?? [];
  const tier = { stone: 1, iron: 2, diamond: 3 }[material] ?? 0;
  if (tool === "sword") return [4 + tier, 1.6];
  if (tool === "axe") return [tier ? 9 : 7, material === "iron" ? 0.9 : tier === 3 ? 1 : 0.8];
  if (tool === "pickaxe") return [2 + tier, 1.2];
  return [1, 4];
};
/** The share of its damage a blow does, this many ticks after the last one. */
const charged = (ticks: number, speed: number) =>
  0.2 + 0.8 * Math.min(1, ((ticks + 0.5) * speed) / 20) ** 2;
/** A body that was just hit takes nothing for this long, except what a harder blow adds. */
const IMMUNE_MS = 500;
const HEARING = 8;

class FakeProcess extends EventEmitter implements ProcessLike {
  exitCode: number | string | null | undefined;
  private done!: (code: number) => void;
  readonly exited = new Promise<number>((resolve) => (this.done = resolve));
  exit(code?: number): void {
    this.done(code ?? 0);
  }
}

const bump = (map: Record<string, number>, key: string, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};
/**
 * REHEARSAL_CLOCK=fast: time jumps from one timer to the next instead of passing, so a whole Minecraft day (20
 * minutes) takes seconds. Real file work still gets its turns of the event loop in between.
 */
const FAST = process.env.REHEARSAL_CLOCK === "fast";
const startFastClock = () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let running = true;
  const ended = (async () => {
    while (running) {
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersToNextTimer();
    }
  })();
  return async () => {
    running = false;
    await ended;
    vi.useRealTimers();
  };
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the sensible stand-in remembers between its own prompts. */
type Mind = {
  /** It has read that its shelter is finished. */
  sheltered?: boolean;
  /** It has read that it slept, so it has a bed somewhere. */
  bed?: boolean;
  /** Choices since it last read that farm work was done; undefined before the first time. */
  sinceFarm?: number;
  /** What it has read that it put away. */
  stored?: Set<string>;
  last?: string;
  again?: number;
  social?: SocialMind;
  /** Builds nothing of its own while its group may have a chest for it. */
  sharing?: boolean;
  builtForGroup?: boolean;
};
type SocialMind = { turn: number; gave: number; asked: Record<string, number> };
type Answer = { goal: string; item?: string; target?: string; count?: number };

/** REHEARSAL_CHOOSER=social: something to do with another citizen, or nothing. Test code only. */
function socialChoice(prompt: string, offered: string[], mind: Mind): Answer | undefined {
  const social = (mind.social ??= { turn: 0, gave: -9, asked: {} });
  social.turn += 1;
  const mob = Number(/^- Hostile mobs: \w+ (\d+) block/m.exec(prompt)?.[1] ?? 99);
  if (mob < 12 || Number(/Hunger: (\d+)/.exec(prompt)?.[1] ?? 20) <= 14) return undefined;
  const inviter = /(\w+) invited you to join/.exec(prompt)?.[1];
  if (inviter && offered.includes("join_community"))
    return { goal: "join_community", target: inviter };
  if (inviter && offered.includes("leave_community")) return { goal: "leave_community" };
  const seen = citizensSeen(prompt).map((citizen) => citizen.name);
  const spare = [...(/^Inventory: (.*)$/m.exec(prompt)?.[1] ?? "").matchAll(/(\w+) x(\d+)/g)].find(
    ([, , count]) => Number(count) >= 4,
  )?.[1];
  if (seen[0] && spare && offered.includes("give_item") && social.turn - social.gave >= 4) {
    social.gave = social.turn;
    return { goal: "give_item", target: seen[0], item: spare, count: 2 };
  }
  const members = membersNamed(prompt) ?? [];
  const ask = seen.find(
    (name) => !members.includes(name) && social.turn - (social.asked[name] ?? -99) >= 15,
  );
  if (ask && offered.includes("invite_citizen")) {
    social.asked[ask] = social.turn;
    return { goal: "invite_citizen", target: ask };
  }
  return undefined;
}

/** The names on the prompt's own line about its group, or undefined without one. */
const membersNamed = (prompt: string) =>
  /^Other members of your community: (.*)$/m
    .exec(prompt)?.[1]
    ?.split(", ")
    .filter((name) => name !== "none");

const citizensSeen = (prompt: string) =>
  [...(/^- Other citizens: (.*)$/m.exec(prompt)?.[1] ?? "").matchAll(/(\w+) (\d+) blocks?\b/g)].map(
    ([, name, blocks]) => ({ name: name!, blocks: Number(blocks) }),
  );

/**
 * REHEARSAL_CHOOSER=sensible: the first thing on a fixed list of needs that this prompt gives reason for, among the
 * goals offered. Test code only (see the top of this file).
 */
function sensibleChoice(prompt: string, offered: string[], mind: Mind) {
  const line = (start: string) =>
    prompt
      .split("\n")
      .find((text) => text.startsWith(start))
      ?.slice(start.length) ?? "";
  const holds = (name: RegExp) => name.test(line("Inventory: "));
  /** How many of the items whose whole name matches are held. */
  const held = (name: RegExp) =>
    [...line("Inventory: ").matchAll(/([a-z_]+) x(\d+)/g)]
      .filter(([, item]) => name.test(item!))
      .reduce((sum, [, , count]) => sum + Number(count), 0);
  const sees = (name: RegExp) => name.test(line("- Blocks: "));
  const hunger = Number(/Hunger: (\d+)/.exec(prompt)?.[1] ?? 20);
  const night = line("- Time of day: ").includes("night");
  const receipt = line("Your last chosen action receipt: ");
  if (/^build_shelter .*— completed/.test(receipt) || prompt.includes("Completed build_shelter"))
    mind.sheltered = true;
  if (prompt.includes("Completed build_community_shelter")) mind.builtForGroup = true;
  const grouped = offered.includes("build_community_shelter");
  const relies = grouped && mind.sharing === true;
  const stores = mind.sheltered === true || (relies && offered.includes("withdraw"));
  if (/^sleep .*— completed/.test(receipt)) mind.bed = true;
  if (/^work_farm .*— completed/.test(receipt)) mind.sinceFarm = 0;
  else if (mind.sinceFarm !== undefined) mind.sinceFarm += 1;
  const stored = (mind.stored ??= new Set());
  const [lastGoal, lastItem = ""] = (mind.last ?? "").split(" ");
  if (lastGoal === "deposit" && /^deposit .*— completed/.test(receipt)) stored.add(lastItem);
  if (lastGoal === "withdraw" && receipt.includes("ITEM_NOT_FOUND")) stored.delete(lastItem);
  // With more kinds held than the prompt lists, "none held" cannot be read from it.
  const listed = !line("Inventory: ").includes("not listed");
  const logs = [...stored].find((item) => item.endsWith("_log"));
  const meals =
    /^(bread|apple|sweet_berries|beef|porkchop|mutton|chicken|carrot|potato|cooked_\w+)$/;
  const food = held(meals);
  const mob = Number(/^\w+ (\d+) block/.exec(line("- Hostile mobs: "))?.[1] ?? 99);
  const wool = ["white", "black", "brown", "gray", "light_gray"].find(
    (colour) => held(new RegExp(`^${colour}_wool$`)) >= 3,
  );
  const bed = mind.bed || holds(/_bed/) || sees(/_bed/);
  const needs: Array<[wanted: boolean, goal: string, item?: string, count?: number]> = [
    [mob < 12 && holds(/_sword|_axe/), "defend"],
    [hunger <= 14 && food > 0, "eat"],
    [hunger <= 14 || food === 0, "gather_food"],
    [night && bed, "sleep"],
    [!mind.sheltered && !relies, "build_shelter"],
    [grouped && !relies && !mind.builtForGroup, "build_community_shelter"],
    [listed && logs !== undefined && held(/_(log|planks)$/) === 0, "withdraw", logs, 8],
    [
      listed && stored.has("cobblestone") && held(/^cobblestone$/) === 0,
      "withdraw",
      "cobblestone",
      8,
    ],
    [!holds(/_pickaxe/), "craft_tools"],
    [!bed && wool !== undefined, "craft_tools", `${wool}_bed`],
    [!bed && !night && line("- Animals: ").includes("sheep"), "craft_tools", "white_bed"],
    [!holds(/_sword/), "craft_tools", "wooden_sword"],
    [!holds(/_hoe/), "craft_tools", "wooden_hoe"],
    [held(/^wheat$/) >= 3, "craft_tools", "bread"],
    // Once a plot is planted it is looked at again now and then.
    [!night && holds(/_hoe/) && (mind.sinceFarm ?? 0) >= 3, "farm"],
    [
      !night && holds(/_hoe/) && mind.sinceFarm === undefined && sees(/water|farmland|wheat/),
      "farm",
    ],
    [stores && held(/^cobblestone$/) >= 16, "deposit", "cobblestone"],
    [stores && held(/^oak_log$/) >= 16, "deposit", "oak_log"],
    [stores && held(/^birch_log$/) >= 16, "deposit", "birch_log"],
    [food < 8, "gather_food"],
    [holds(/_pickaxe/) && held(/^cobblestone$/) < 16, "mine_stone"],
    [held(/_log$/) < 16, "gather_wood"],
    [!night, "explore"],
  ];
  // What has just failed is left alone for one choice, and so is what has been chosen five times running.
  const failed = receipt.includes("did not complete") && !receipt.includes("INTERRUPTED");
  const [, goal, item, count] = needs.find(
    ([wanted, name, what]) =>
      wanted &&
      offered.includes(name) &&
      !(mind.last === `${name} ${what ?? ""}` && (failed || (mind.again ?? 0) >= 5)),
  ) ?? [true, "rest"];
  const chosen = `${goal} ${item ?? ""}`;
  mind.again = mind.last === chosen ? (mind.again ?? 0) + 1 : 1;
  mind.last = chosen;
  return { goal, item, count };
}

describe.skipIf(!process.env.REHEARSAL)("offline demo rehearsal", () => {
  const TICKS = Number(process.env.REHEARSAL_TICKS ?? 120);
  const PACE = Number(process.env.REHEARSAL_PACE_MS ?? 500);
  const COOLDOWN = Number(process.env.REHEARSAL_COOLDOWN_S ?? 1);
  const SEED = Number(process.env.REHEARSAL_SEED ?? 1);
  const DURATION = TICKS * PACE;
  const DAYS = SCRIPT?.days ?? Number(process.env.REHEARSAL_DAYS ?? 2);
  const ZOMBIES = process.env.REHEARSAL_ZOMBIES ?? "night";
  const CHOOSER = process.env.REHEARSAL_CHOOSER ?? "random";

  it(
    `runs ${IDS.length} through the demo launcher`,
    async () => {
      const out = process.env.REHEARSAL_OUT ?? mkdtempSync(join(tmpdir(), "civ-rehearsal-"));
      mkdirSync(out, { recursive: true });
      const consoleFile = join(out, "console.log");
      writeFileSync(consoleFile, "");
      const write = (line: string) => appendFileSync(consoleFile, `${line}\n`);
      const real = { log: console.log, warn: console.warn, error: console.error };
      for (const kind of ["log", "warn", "error", "info", "debug"] as const)
        vi.spyOn(console, kind).mockImplementation((...args: unknown[]) =>
          write(`${new Date().toISOString()} ${kind}: ${args.map(String).join(" ").slice(0, 600)}`),
        );
      const rejections: string[] = [];
      const onRejection = (reason: unknown) => void rejections.push(String(reason));
      process.on("unhandledRejection", onRejection);

      // Seeded, so the stand-in's and the world's picks repeat (timing still varies).
      let state = SEED >>> 0;
      const random = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

      // ---- world ----
      const fixtures = (await import(
        /* @vite-ignore */ fileURLToPath(
          new URL(
            "../../../../packages/skills/src/testing/mineflayer-craft-fixture.ts",
            import.meta.url,
          ),
        )
      )) as Fixtures;
      const world = fixtures.createSharedCraftWorld();
      const bodiesByName = new Map<string, Fixture>();
      const fx = new Map<string, Fixture>();
      const truth = {
        deaths: {} as Record<string, number>,
        injectedDeaths: 0,
        combatDeaths: 0,
        zombies: 0,
        zombieHits: 0,
        /** Nights slept through, which end at once, as they do for a citizen alone on a server. */
        nightsSlept: 0,
        nights: 0,
        planted: 0,
        ripeHarvested: 0,
        crafted: {} as Record<string, number>,
        eaten: {} as Record<string, number>,
        inChests: {} as Record<string, number>,
        respawns: 0,
        attacksOnCitizens: {} as Record<string, number>,
        itemsReceived: {} as Record<string, number>,
        /** Thrown and picked up, and not recorded as a gift. */
        handedOver: [] as Array<{ from: string; to: string; name: string; count: number }>,
      };
      const stopFastClock = FAST ? startFastClock() : undefined;
      const start = Date.now();
      const elapsed = () => Date.now() - start;
      let entityId = 10_000;

      const block = (x: number, y: number, z: number, name: string) =>
        world.blocks.set(`${x},${y},${z}`, name);
      const free = (x: number, y: number, z: number) =>
        !world.blocks.has(`${x},${y},${z}`) || world.blocks.get(`${x},${y},${z}`) === "air";
      const replenish = (initial: boolean) => {
        for (const [index, id] of IDS.entries()) {
          const x = START_X[id]!;
          const log = index < 2 ? "oak_log" : "birch_log";
          for (let i = 0; i < 9; i++)
            for (let h = 0; h < 3; h++) {
              const [bx, bz] = [x - 3 + (i % 3) * 3, -10 - Math.floor(i / 3) * 3];
              if (free(bx, 64 + h, bz)) block(bx, 64 + h, bz, log);
            }
          for (let i = 0; i < 6; i++)
            if (free(x - 2 + i, 64, 8)) block(x - 2 + i, 64, 8, "sweet_berry_bush");
          for (let i = 0; i < 4; i++)
            if (free(x - 2 + i, 64, 12)) block(x - 2 + i, 64, 12, "stone");
        }
        if (!initial) return;
        for (const cx of [3, 33])
          for (let dx = -3; dx <= 3; dx++)
            for (let dz = -3; dz <= 3; dz++)
              block(cx + dx, 63, 20 + dz, dx === 0 && dz === 0 ? "water" : "grass_block");
      };
      replenish(true);

      // Away from the start the land is not bare: every 16x16 area has grass and trees, some have a pond, stone,
      // bushes or an animal. An area is laid out once, before anyone can walk to it.
      const laidOut = new Set<string>();
      const layOutLand = () => {
        for (const bot of bots()) {
          const at = bot.entity.position;
          for (let cx = Math.floor(at.x / 16) - 3; cx <= Math.floor(at.x / 16) + 3; cx++)
            for (let cz = Math.floor(at.z / 16) - 3; cz <= Math.floor(at.z / 16) + 3; cz++) {
              const area = `${cx},${cz}`;
              if (laidOut.has(area)) continue;
              laidOut.add(area);
              // The start itself is laid out above.
              if (cx >= -1 && cx <= 2 && cz >= -2 && cz <= 1) continue;
              const [x, z] = [cx * 16, cz * 16];
              const spot = () => 1 + Math.floor(random() * 14);
              const kind = pick(["pond", "stone", "bushes", "cow", "pig", "sheep"] as const);
              if (kind === "pond")
                for (let dx = 0; dx < 7; dx++)
                  for (let dz = 0; dz < 7; dz++)
                    block(
                      x + 4 + dx,
                      63,
                      z + 4 + dz,
                      dx === 3 && dz === 3 ? "water" : "grass_block",
                    );
              else if (kind === "stone")
                for (let i = 0; i < 9; i++)
                  block(x + 5 + (i % 3), 64, z + 5 + Math.floor(i / 3), "stone");
              else if (kind === "bushes")
                for (let i = 0; i < 4; i++) block(x + 5 + i, 64, z + 6, "sweet_berry_bush");
              else addMob(kind, "animal", x + 8, z + 8, 1e12);
              const log = pick(["oak_log", "birch_log"]);
              for (let tree = 0; tree < 2; tree++) {
                const [tx, tz] = [x + spot(), z + (tree ? 14 : 1)];
                for (let h = 0; h < 4; h++) block(tx, 64 + h, tz, log);
              }
              for (let i = 0; i < 5; i++) growGrass(x + spot(), z + spot());
            }
        }
      };
      const growGrass = (x: number, z: number) => {
        if (!free(x, 64, z) || world.blocks.get(`${x},63,${z}`) === "water") return;
        block(x, 63, z, "grass_block");
        block(x, 64, z, "short_grass");
      };
      for (let i = 0; i < 24; i++) growGrass(-4 + i * 2, 5);

      const bots = () => [...fx.values()].map((f) => f.bot);
      const broadcast = (event: string, ...args: unknown[]) => {
        for (const bot of bots()) bot.emit(event, ...args);
      };
      const give = (id: string, name: string, count: number) => {
        const { bot, items } = fx.get(id)!;
        const held = items.find((s) => s.name === name && s.count + count <= 64);
        if (held) return void (held.count += count);
        const slot = bot.inventory.slots.findIndex((s, i) => i >= 9 && i <= 44 && !s);
        if (slot < 0) return;
        const stack = {
          name,
          type: bot.registry.itemsByName[name]!.id,
          count,
          slot,
          metadata: null,
        };
        items.push(stack);
        bot.inventory.slots[slot] = stack;
      };
      const take = (id: string, stack: Stack, count: number) => {
        const { bot, items } = fx.get(id)!;
        stack.count -= count;
        if (stack.count > 0) return;
        items.splice(items.indexOf(stack), 1);
        bot.inventory.slots[stack.slot] = null;
        if (bot.heldItem === stack) bot.heldItem = null;
      };
      /** The bed each citizen last slept in. */
      const homes = new Map<string, Pos>();
      const spawnPoint = (id: string) => {
        const { bot } = fx.get(id)!;
        const bed = homes.get(id);
        const stands = bed && world.blocks.get(`${bed.x},${bed.y},${bed.z}`)?.endsWith("_bed");
        return Object.assign(
          bot.entity.position,
          stands ? { x: bed.x + 0.5, y: 64, z: bed.z + 1.5 } : startOf(id),
        );
      };
      const dead = new Set<string>();
      const die = (id: string, how: "injected" | "combat") => {
        const { bot, items } = fx.get(id)!;
        if (dead.has(id)) return false;
        dead.add(id);
        bump(truth.deaths, id);
        count(id, "deaths");
        truth[how === "injected" ? "injectedDeaths" : "combatDeaths"] += 1;
        bot.health = 0;
        // The death message the server sends: /kill for the planned deaths, else a zombie's blow.
        const text = (value: string) => ({ type: "string", value });
        (bot["_client"] as EventEmitter).emit("death_combat_event", {
          message: {
            type: "compound",
            value:
              how === "injected"
                ? { translate: text("death.attack.genericKill") }
                : {
                    translate: text("death.attack.mob"),
                    with: { type: "list", value: [{ translate: text("entity.minecraft.zombie") }] },
                  },
          },
        });
        bot.emit("death");
        broadcast("entityDead", bot.entity);
        // As in the game, the pack lies where the citizen died for five minutes.
        const { x, y, z } = bot.entity.position;
        const Vec = bot.entity.position.constructor;
        for (const stack of items) {
          const drop = dropItem(stack.name, stack.count, new Vec(x, y + 0.25, z));
          setTimeout(() => {
            const at = world.dropped.indexOf(drop);
            if (at < 0) return;
            world.dropped.splice(at, 1);
            delete world.entities[String(drop.id)];
            broadcast("entityGone", drop);
          }, 300_000);
        }
        items.splice(0);
        bot.inventory.slots.fill(null);
        bot.heldItem = null;
        return true;
      };
      const hurt = (id: string, damage: number, by: unknown) => {
        const { bot } = fx.get(id)!;
        if (dead.has(id)) return;
        bot.health = Math.max(0, bot.health - damage);
        broadcast("entityHurt", bot.entity, by);
        bot.emit("health");
        if (bot.health <= 0) die(id, "combat");
      };

      /** What a mob cannot walk or hit through. An open door is no wall. */
      const solid = (x: number, y: number, z: number) => {
        for (const bot of bots()) {
          const found = bot.blockAt(new bot.entity.position.constructor(x, y, z)) as
            (Block & { boundingBox?: string; getProperties(): { open?: boolean } }) | null;
          // Loaded for this citizen; what is loaded for nobody stops a mob.
          if (found) return found.boundingBox === "block" && found.getProperties().open !== true;
        }
        return true;
      };
      /** Where a mob coming from height `y` can stand in this column: up one block or down three, as in the game. */
      const footing = (x: number, y: number, z: number) =>
        [y, y + 1, y - 1, y - 2, y - 3].find(
          (h) => solid(x, h - 1, z) && !solid(x, h, z) && !solid(x, h + 1, z),
        );
      /** The cells from here to the one nearest `to` that can be reached on foot, found best first. */
      const route = (from: Pos, to: Pos): Array<[x: number, y: number, z: number]> => {
        type Node = { at: [number, number, number]; steps: number; left: number; back?: Node };
        const left = (x: number, z: number) => Math.hypot(x + 0.5 - to.x, z + 0.5 - to.z);
        const [x0, z0] = [Math.floor(from.x), Math.floor(from.z)];
        const first: Node = { at: [x0, Math.round(from.y), z0], steps: 0, left: left(x0, z0) };
        const open = [first];
        const seen = new Set([`${x0},${z0}`]);
        let best = first;
        for (let looked = 0; open.length && looked < 600 && best.left > 1; looked++) {
          let next = 0;
          for (let i = 1; i < open.length; i++)
            if (open[i]!.steps + open[i]!.left < open[next]!.steps + open[next]!.left) next = i;
          const [node] = open.splice(next, 1) as [Node];
          if (node.left < best.left) best = node;
          const [x, y, z] = node.at;
          for (const [dx, dz] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ] as const) {
            const key = `${x + dx},${z + dz}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const h = footing(x + dx, y, z + dz);
            if (h === undefined) continue;
            open.push({
              at: [x + dx, h, z + dz],
              steps: node.steps + 1,
              left: left(x + dx, z + dz),
              back: node,
            });
          }
        }
        const cells: Node["at"][] = [];
        for (let node: Node | undefined = best; node?.back; node = node.back)
          cells.unshift(node.at);
        return cells;
      };
      /** No wall between two bodies, at the height of their heads. */
      const inTheOpen = (a: Pos, b: Pos) => {
        for (let i = 0; i <= 8; i++) {
          const between = (p: "x" | "y" | "z") => Math.floor(a[p] + ((b[p] - a[p]) * i) / 8);
          if (solid(between("x"), between("y") + 1, between("z"))) return false;
        }
        return true;
      };

      const mobs = new Map<number, Entity & { until: number }>();
      const addMob = (name: string, type: string, x: number, z: number, lifeMs: number) => {
        const Vec = fx.get(IDS[0]!)!.bot.entity.position.constructor;
        const mob = {
          id: entityId++,
          name,
          type,
          position: new Vec(x, 64, z),
          height: 1.4,
          width: 0.9,
          health: EASY && type === "hostile" ? 20 : 10,
          metadata: [],
          until: elapsed() + lifeMs,
        };
        mobs.set(mob.id, mob);
        world.entities[String(mob.id)] = mob;
      };
      const lastBlow = new Map<number, { at: number; damage: number }>();
      const removeMob = (id: number, killed: boolean) => {
        const mob = mobs.get(id);
        if (!mob) return;
        mobs.delete(id);
        if (killed) broadcast("entityDead", mob);
        delete world.entities[String(id)];
        broadcast("entityGone", mob);
        if (!killed) return;
        const loot: Record<string, Array<[string, number]>> = {
          cow: [["beef", 2]],
          pig: [["porkchop", 2]],
          sheep: [
            ["white_wool", 1],
            ["mutton", 1],
          ],
          chicken: [["chicken", 1]],
        };
        for (const [name, count] of loot[mob.name] ?? []) dropItem(name, count, mob.position);
      };
      const dropItem = (name: string, count: number, position: Pos) => {
        const drop = {
          id: world.nextEntityId++,
          name: "item",
          type: "other",
          objectType: "Item",
          position,
          item: { name, count },
          since: Date.now(),
          getDroppedItem: () => ({ name, count: drop.item.count }),
        };
        world.dropped.push(drop);
        world.entities[String(drop.id)] = drop;
        return drop;
      };

      // Wheat ripens in about 1.4 days, as it does on wet soil.
      /** Ticks of night that sleeping has skipped. Crops do not grow in them, as in the game. */
      let skipped = 0;
      const timeOfDayNow = () =>
        SCRIPT?.timeOfDay ?? Math.floor(FIRST_TIME + worldTicks() + skipped) % 24_000;
      const worldTicks = () => (elapsed() / DURATION) * DAYS * 24_000;
      const planted = new Map<string, number>();
      const wheatAge = ({ x, y, z }: Pos) =>
        Math.min(7, Math.floor((worldTicks() - (planted.get(`${x},${y},${z}`) ?? 0)) / 4_800));

      const wireBot = (id: string, index: number) => {
        const fixture = fixtures.createMineflayerCraftFixture({
          sharedWorld: world,
          pickupDelayMs: 500,
          start: startOf(id),
        });
        fx.set(id, fixture);
        bodiesByName.set(NAMES[id]!, fixture);
        const bot = fixture.bot;
        Object.assign(bot.entity, {
          id: index + 1,
          name: "player",
          type: "player",
          username: NAMES[id],
          height: 1.8,
          width: 0.6,
        });
        world.entities[String(index + 1)] = bot.entity;
        const bareBlockAt = bot.blockAt.bind(bot);
        const blockAt = (position: Pos) => {
          const { x, z } = bot.entity.position;
          // Paper's usual view distance, ten chunks: what is further off is not loaded.
          if (Math.max(Math.abs(position.x - x), Math.abs(position.z - z)) > 160)
            return null as unknown as Block;
          const found = bareBlockAt(position);
          return found.name === "wheat" ? { ...found, metadata: wheatAge(found.position) } : found;
        };
        const findBlocks = bot.findBlocks.bind(bot);
        const activate = bot.activateBlock.bind(bot);
        const dig = bot["dig"] as (target: Block) => Promise<void>;
        const consume = bot["consume"] as () => Promise<void>;
        let lastSwing = 0;
        const craft = bot["craft"] as (...args: unknown[]) => Promise<void>;
        Object.assign(bot, EventEmitter.prototype, {
          blockAt,
          _client: new EventEmitter(),
          // No server confirms clicks here, so crafting goes through the craft call of the test world below.
          _syncWindow: undefined,
          username: NAMES[id],
          uuid: id,
          players: {},
          game: { dimension: "minecraft:overworld" },
          // The server side of a respawn: back at the start with full health and food.
          respawn: () => {
            setTimeout(() => {
              dead.delete(id);
              bot.health = 20;
              bot.food = 20;
              truth.respawns += 1;
              spawnPoint(id);
              bot.emit("spawn");
            }, PACE);
          },
          clearControlStates: () => undefined,
          consume: async () => {
            const eaten = bot.heldItem?.name;
            await consume.call(bot);
            if (eaten) bump(truth.eaten, eaten);
          },
          craft: async (
            recipe: { result: { id: number; count: number } },
            crafts: number,
            table: unknown,
          ) => {
            await craft.call(bot, recipe, crafts, table);
            const made = Object.values(bot.registry.itemsByName).find(
              (item) => item.id === recipe.result.id,
            );
            bump(truth.crafted, made!.name, crafts * recipe.result.count);
          },
          setControlState: () => undefined,
          getControlState: () => false,
          loadPlugin: () => undefined,
          chat: () => undefined,
          whisper: () => undefined,
          quit: () => undefined,
          end: () => undefined,
          look: async () => undefined,
          lookAt: async () => undefined,
          stopDigging: () => undefined,
          // Drops land on the ground. The fixture left one on top of a trunk, where nobody could reach it.
          dig: async (target: Block) => {
            const before = fixture.dropped.length;
            const { name, position } = target;
            const ripe = name === "wheat" && wheatAge(position) === 7;
            await dig.call(bot, target);
            const at = position.offset(0.5, 0, 0.5);
            // Vanilla: one short grass in eight gives a seed; wheat gives its seed back, and grain when ripe.
            if (name === "short_grass" && random() < 1 / 8) dropItem("wheat_seeds", 1, at);
            if (name === "wheat") dropItem("wheat_seeds", ripe ? 2 : 1, at);
            if (ripe) {
              dropItem("wheat", 1, at);
              truth.ripeHarvested += 1;
            }
            for (const drop of fixture.dropped.slice(before)) drop.position.y = 64.25;
          },
          // Matching by predicate, which real Mineflayer allows and the fixture did not.
          findBlocks: (opts: { matching: unknown; maxDistance?: number; count?: number }) => {
            if (typeof opts.matching !== "function") return findBlocks(opts);
            const test = opts.matching as (b: Block) => boolean;
            const Vec = bot.entity.position.constructor;
            const found: Array<{ d: number; p: Pos }> = [];
            for (const key of world.blocks.keys()) {
              const [x, y, z] = key.split(",").map(Number) as [number, number, number];
              const p = new Vec(x, y, z);
              const d = bot.entity.position.distanceTo(new Vec(x + 0.5, y + 0.5, z + 0.5));
              if (d <= (opts.maxDistance ?? 16) && test(blockAt(p))) found.push({ d, p });
            }
            return found
              .sort((a, b) => a.d - b.d)
              .slice(0, opts.count ?? 1)
              .map((f) => f.p);
          },
          activateBlock: async (target: Block) => {
            const held = bot.heldItem;
            const { x, y, z } = target.position;
            const here = blockAt(target.position).name;
            if (held?.name.endsWith("_hoe") && (here === "grass_block" || here === "dirt"))
              return void block(x, y, z, "farmland");
            if (held?.name === "wheat_seeds" && here === "farmland") {
              take(id, held, 1);
              truth.planted += 1;
              planted.set(`${x},${y + 1},${z}`, worldTicks());
              return void block(x, y + 1, z, "wheat");
            }
            return activate(target);
          },
          sleep: async (bed: Block) => {
            const near = [...mobs.values()].some(
              (m) => m.type === "hostile" && m.position.distanceTo(bot.entity.position) <= 8,
            );
            if (near) throw new Error("There are monsters nearby");
            bot.isSleeping = true;
            // A bed sets the place a citizen comes back to.
            homes.set(id, bed.position);
            // A hundred ticks in bed, and with everybody asleep it is morning.
            setTimeout(() => {
              if (!bot.isSleeping) return;
              if (IDS.every((other) => fx.get(other)!.bot.isSleeping)) {
                truth.nightsSlept += 1;
                skipped += 24_000 - timeOfDayNow();
                bot.time.timeOfDay = timeOfDayNow();
              }
              bot.isSleeping = false;
              bot.emit("wake");
            }, 5_000);
          },
          wake: async () => {
            bot.isSleeping = false;
          },
          attack: (target: Entity) => {
            const victim = IDS.find((other) => fx.get(other)!.bot.entity.id === target.id);
            if (victim) {
              bump(truth.attacksOnCitizens, `${id}->${victim}`);
              return void hurt(victim, 3, bot.entity);
            }
            const mob = mobs.get(target.id);
            if (!mob) return;
            let damage = 5;
            if (EASY) {
              const [full, speed] = weapon(bot.heldItem?.name);
              damage = full * charged((Date.now() - lastSwing) / 50, speed);
              lastSwing = Date.now();
              const last = lastBlow.get(mob.id);
              if (last && Date.now() - last.at < IMMUNE_MS) {
                if (damage <= last.damage) return;
                lastBlow.set(mob.id, { at: last.at, damage });
                damage -= last.damage;
              } else lastBlow.set(mob.id, { at: Date.now(), damage });
            }
            mob.health = (mob.health ?? 10) - damage;
            broadcast("entityHurt", mob);
            if (mob.health <= 0) removeMob(mob.id, true);
          },
          // A thrown stack is picked up by the nearest other citizen within reach, as the server would report it.
          toss: async (type: number, _meta: null, count: number) => {
            const stack = fixture.items.find((s) => s.type === type);
            if (stack) throwStack(id, stack, count);
          },
          tossStack: async (stack: Stack) => throwStack(id, stack, stack.count),
        });
        return fixture;
      };
      const throwStack = (from: string, stack: Stack, count: number) => {
        const origin = fx.get(from)!.bot.entity.position;
        const to = IDS.filter((other) => other !== from && !dead.has(other))
          .map((other) => ({
            other,
            d: origin.distanceTo(fx.get(other)!.bot.entity.position),
          }))
          .filter((c) => c.d <= 4.5)
          .sort((a, b) => a.d - b.d)[0]?.other;
        const moved = Math.min(count, stack.count);
        const name = stack.name;
        take(from, stack, moved);
        const drop = {
          id: world.nextEntityId++,
          position: { x: origin.x, y: origin.y + 1.32, z: origin.z },
          getDroppedItem: () => ({ name, count: moved }),
        };
        broadcast("entitySpawn", drop);
        broadcast("itemDrop", drop);
        if (!to) return;
        setTimeout(() => {
          give(to, name, moved);
          bump(truth.itemsReceived, to, moved);
          truth.handedOver.push({ from, to, name, count: moved });
          broadcast("playerCollect", fx.get(to)!.bot.entity, drop);
          broadcast("entityGone", drop);
        }, 100);
      };
      IDS.forEach(wireBot);
      if (process.env.REHEARSAL_START) layOutLand();
      for (const [id, begin] of Object.entries(SCRIPT?.start ?? {})) {
        const { bot } = fx.get(id)!;
        for (const [name, n] of Object.entries(begin.items ?? {})) give(id, name, n);
        if (begin.at)
          Object.assign(bot.entity.position, { x: begin.at[0] + 0.5, z: begin.at[1] + 0.5 });
        if (begin.food !== undefined) bot.food = begin.food;
      }
      for (const id of IDS)
        for (const other of IDS)
          if (other !== id)
            fx.get(id)!.bot.players[NAMES[other]!] = {
              username: NAMES[other],
              uuid: other,
              entity: fx.get(other)!.bot.entity,
            };
      for (const [name, kind] of [
        ["cow", "animal"],
        ["sheep", "animal"],
        ["pig", "animal"],
      ] as const)
        for (const cx of [3, 33]) addMob(name, kind, cx + random() * 4 - 2, 15, 1e12);

      /**
       * Walking takes as long as it does in the game, or a wandering citizen is far away in seconds. The body moves
       * all the way along, so a walk cut short still got somewhere and a fleeing citizen leaves its zombie behind.
       */
      const walk = async (
        at: Pos,
        aim: { x: number; z: number },
        { signal, timeoutMs = 20_000 }: { signal?: AbortSignal; timeoutMs?: number },
        speed = 4.3,
      ) => {
        let last = Date.now();
        const until = last + timeoutMs;
        while (!signal?.aborted && last < until) {
          const gap = Math.hypot(aim.x - at.x, aim.z - at.z);
          if (gap < 2.01) return true;
          await sleep(Math.min(50, Math.max(1, ((gap - 2) / speed) * 1000)));
          const step = Math.min(gap - 2, ((Date.now() - last) / 1000) * speed);
          last = Date.now();
          if (signal?.aborted) break;
          at.x += (step * (aim.x - at.x)) / gap;
          at.z += (step * (aim.z - at.z)) / gap;
        }
        return false;
      };
      for (const [name, x, y, z] of SCRIPT?.blocks ?? []) block(x, y, z, name);
      for (const [name, x, z] of SCRIPT?.animals ?? []) addMob(name, "animal", x, z, 1e12);

      const backend = { name: "rehearsal-world" } as NavigationBackend;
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
          [key]: (bot: unknown, ...args: unknown[]) => {
            const mine = [...fx.values()].find((f) => f.bot === bot);
            if (!mine) throw new Error("unknown simulated body");
            const nav = mine.nav as unknown as Record<string, (...a: unknown[]) => unknown>;
            if (key === "followEntity" || key === "escapeFrom") {
              const at = mine.bot.entity.position;
              const aim = args[0] as { position?: Pos; x?: number; z?: number };
              const target = aim?.position ?? (typeof aim?.x === "number" ? aim : undefined);
              const done = () => ok({ position: { x: at.x, y: at.y, z: at.z }, distance: 1 }, 1);
              if (!target) return Promise.resolve(done());
              const options = (args.find(
                (arg) => arg && typeof arg === "object" && ("signal" in arg || "timeoutMs" in arg),
              ) ?? {}) as { signal?: AbortSignal; timeoutMs?: number };
              const length = Math.hypot(target.x! - at.x, target.z! - at.z) || 1;
              // Away for 14 blocks (`walk` stops 2 short), or to the target; running, 5.6 blocks a second.
              const part = key === "escapeFrom" ? -16 / length : 1;
              const goal = {
                x: at.x + part * (target.x! - at.x),
                z: at.z + part * (target.z! - at.z),
              };
              return walk(at, goal, options, 5.6).then((arrived) =>
                arrived
                  ? done()
                  : options.signal?.aborted
                    ? fail("CANCELLED", "Walk cancelled", 1, false)
                    : fail("TIMEOUT", "Walk not finished in time", 1, true),
              );
            }
            if (key === "stop" || key === "probeReachability")
              return nav[key]!.call(mine.nav, bot, ...args);
            // As the pathfinder: the goal is the cell the point is in, also for a dropped item's exact position.
            const aim = args[0] as Pos;
            const point = { x: Math.floor(aim.x), y: aim.y, z: Math.floor(aim.z) };
            const rest = args.slice(1);
            const at = mine.bot.entity.position;
            const options = (args.find(
              (arg) => arg && typeof arg === "object" && ("signal" in arg || "timeoutMs" in arg),
            ) ?? {}) as { signal?: AbortSignal; timeoutMs?: number };
            return walk(at, { x: point.x + 0.5, z: point.z + 0.5 }, options).then((arrived) =>
              arrived
                ? nav[key]!.call(mine.nav, bot, point, ...rest)
                : options.signal?.aborted
                  ? fail("CANCELLED", "Walk cancelled", 1, false)
                  : fail("TIMEOUT", "Walk not finished in time", 1, true),
            );
          },
        });
      setNavigationBackend(backend);

      // ---- what happened ----
      let manager: AgentManager | undefined;
      let segment = 0;
      const community: Record<string, string | undefined> = Object.fromEntries(
        IDS.map((id) => [id, EXAMPLE.communities.find((c) => c.memberIds.includes(id))?.id]),
      );
      const membersOf = (communityId: string) => {
        const directory = manager!["store"].getCommunityDirectory();
        return IDS.filter((id) => directory.communityOf(id) === communityId);
      };
      const goals: Record<
        string,
        {
          offered: number;
          chosen: number;
          started: number;
          ok: number;
          fail: number;
          codes: Record<string, number>;
        }
      > = {};
      const goal = (name: string) =>
        (goals[name] ??= { offered: 0, chosen: 0, started: 0, ok: 0, fail: 0, codes: {} });
      const eventCounts: Record<string, number> = {};
      const perCitizen = Object.fromEntries(
        IDS.map((id) => [
          id,
          {
            decisions: 0,
            skipped: {} as Record<string, number>,
            tasksOk: 0,
            tasksFail: 0,
            physicalOk: 0,
            physicalFail: {} as Record<string, number>,
            conversations: 0,
            worstStreak: 0,
            worstStreakWhat: "",
            streak: 0,
            last: "",
            maxBusyMs: 0,
            maxBusyWhat: "",
          },
        ]),
      );
      /** Per launch and citizen: what the report of that launch should say. */
      const byLaunch: Array<Record<string, Record<string, number>>> = [];
      const count = (id: string, what: string, by = 1) =>
        bump(((byLaunch[segment - 1] ??= {})[id] ??= {}), what, by);
      /** Every failed task by who started it, to show loops the streak misses when other tasks interleave. */
      const failuresBySource: Record<string, number> = {};
      const open = new Map<
        string,
        { task: string; goal: string; byModel: boolean; source: string }
      >();
      const allowed = new Map<string, Set<string>>();
      const leaks: Record<string, number> = {};
      const speech: Record<string, number> = {};
      /** Every recorded gift, whether that citizen got it, and who then read of it. */
      const gifts: Array<{ words: string; arrived: boolean; told: Record<string, boolean> }> = [];
      const communicationRefused: Record<string, number> = {};
      const crashes: Record<string, number> = {};
      const built = {
        started: [] as string[],
        completed: [] as string[],
      };
      const NOT_PHYSICAL = [
        "observeNearby",
        "communicate",
        "claimHome",
        "deferCapability",
        "blocked",
      ];
      const distanceBetween = (a: string, b: string) =>
        fx.get(a)!.bot.entity.position.distanceTo(fx.get(b)!.bot.entity.position);

      const plan = Object.fromEntries(
        IDS.map((id) => [
          id,
          (SCRIPT?.steps[id] ?? []).map((step) => ({
            ...step,
            offered: undefined as boolean | undefined,
            done: false,
            ok: 0,
            results: [] as string[],
          })),
        ]),
      );
      const current = (id: string) => plan[id]!.find((step) => !step.done);
      const scriptEnded = () => Boolean(SCRIPT) && IDS.every((id) => !current(id));
      const held = (id: string, name: string) =>
        fx
          .get(id)!
          .bot.inventory.items()
          .reduce((sum, item) => sum + (item.name === name ? item.count : 0), 0);
      const followScript = (id: string, event: SimEvent, goalName?: string) => {
        const step = current(id);
        if (!step) return;
        const p = event.payload as Record<string, unknown>;
        if (event.type === step.until) step.done = true;
        if (goalName !== step.goal) return;
        const success = event.type === "TaskCompleted";
        step.results.push(success ? "ok" : `${String(p.code)}: ${String(p.error)}`);
        if (success) step.ok += 1;
        if (step.holds) step.done = held(id, step.holds[0]) >= step.holds[1];
        else if (!step.until && step.ok >= (step.times ?? 1)) step.done = true;
        if (step.results.length >= (step.tries ?? 12)) step.done = true;
      };

      const observe = (event: SimEvent) => {
        const id = event.citizenId;
        const p = event.payload as Record<string, unknown>;
        bump(eventCounts, event.type);
        const text = JSON.stringify(p);
        const visibility = p.visibility as
          | {
              class?: string;
              audienceIds?: string[];
              audience?: { communityId?: string };
              communityId?: string;
            }
          | undefined;
        // Who the event itself says may learn the words in it.
        for (const marker of text.match(/M~[a-z_]+~[a-z_]+~\d+~/g) ?? []) {
          const set = allowed.get(marker) ?? new Set<string>();
          allowed.set(marker, set);
          if (visibility?.class === "observer_only" || event.type === "LLMDecisionMade") continue;
          for (const listener of visibility?.audienceIds ?? []) set.add(listener);
          const to = visibility?.audience?.communityId ?? visibility?.communityId;
          if (to) for (const member of membersOf(to)) set.add(member);
          if (id) set.add(id);
        }
        if (event.type === "ConversationOccurred" && id) {
          perCitizen[id]!.conversations += 1;
          if (p.cause !== "joint_work") count(id, "conversations");
          bump(speech, String(visibility?.class));
          if (visibility?.class === "nearby_speech")
            for (const listener of (p.listenerIds as string[]) ?? [])
              if (distanceBetween(id, listener) > HEARING + 0.5)
                bump(leaks, `speech from ${id} delivered to ${listener} out of hearing`);
        }
        if (event.type === "ItemTransferCompleted" && p.gift) {
          const got = truth.handedOver.findIndex(
            (h) => h.from === id && h.to === p.receiver && h.name === p.item && h.count === p.count,
          );
          if (got >= 0) truth.handedOver.splice(got, 1);
          gifts.push({
            words: String(p.summary),
            arrived: got >= 0,
            told: { [id!]: false, [String(p.receiver)]: false },
          });
        }
        if (event.type === "ErrorOccurred") bump(crashes, `${id} ${String(p.error).slice(0, 160)}`);
        if (event.type === "ConstructionStarted") built.started.push(`${id} ${text.slice(0, 200)}`);
        if (id && plan[id] && event.type === current(id)?.until) followScript(id, event);
        if (event.type === "ConstructionCompleted")
          built.completed.push(`${id} at ${Math.round(elapsed() / 1000)} s ${text.slice(0, 200)}`);
        if (!id || !perCitizen[id]) return;
        const c = perCitizen[id];
        if (event.type === "LLMDecisionMade") {
          c.decisions += 1;
          count(id, "decisions");
          goal(String(p.goal)).chosen += 1;
        }
        if (event.type === "LLMSkipped") bump(c.skipped, String(p.error).slice(0, 120));
        if (event.type === "ActionCompleted" && typeof p.action === "string")
          if (!NOT_PHYSICAL.includes(p.action)) {
            c.physicalOk += 1;
            count(id, "actionsOk");
          }
        if (event.type === "ActionFailed" && typeof p.action === "string") {
          if (p.action === "communicate") bump(communicationRefused, String(p.code));
          if (!NOT_PHYSICAL.includes(p.action)) {
            bump(c.physicalFail, String(p.code ?? "UNKNOWN"));
            count(id, "actionsFailed");
          }
        }
        if (event.type === "TaskStarted") {
          const byModel = p.source === "llm";
          open.set(id, {
            task: String(p.task),
            goal: String(p.goal),
            byModel,
            source: String(p.source),
          });
          if (byModel) goal(String(p.goal)).started += 1;
        }
        if (event.type === "TaskCompleted" || event.type === "TaskFailed") {
          const started = open.get(id);
          open.delete(id);
          followScript(id, event, started?.byModel ? started.goal : undefined);
          const success = event.type === "TaskCompleted";
          if (success) c.tasksOk += 1;
          else {
            c.tasksFail += 1;
            const source = started?.task === p.task ? (started?.source ?? "unknown") : "unknown";
            bump(failuresBySource, `${id} ${source} ${String(p.task)} ${String(p.code)}`);
          }
          if (!success && !p.code)
            bump(crashes, `${id} task threw: ${String(p.error).slice(0, 200)}`);
          if (started?.byModel && started.task === p.task) {
            const g = goal(started.goal);
            if (success) g.ok += 1;
            else {
              g.fail += 1;
              bump(g.codes, `${String(p.code)}: ${String(p.error).slice(0, 110)}`);
            }
          }
          const key = success
            ? ""
            : `${String(p.task)} ${String(p.code)} ${String(p.error).slice(0, 100)}`;
          c.streak = success ? 0 : key === c.last ? c.streak + 1 : 1;
          c.last = key;
          if (c.streak > c.worstStreak) {
            c.worstStreak = c.streak;
            c.worstStreakWhat = key;
          }
        }
      };

      // ---- models ----
      // Across the restart at 0.6, so the report of the resumed launch has failed calls to count too.
      const failFrom = DURATION * 0.45;
      const failTo = Math.min(DURATION * 0.7, failFrom + 900_000);
      const standIn = Object.fromEntries(
        IDS.map((id) => [
          id,
          {
            attempts: 0,
            answered: 0,
            failedOnPurpose: 0,
            inputTokens: 0,
            outputTokens: 0,
            goals: {} as Record<string, number>,
            communications: {} as Record<string, number>,
            ownSecretSeen: 0,
            promptsWithOthersSpeech: 0,
            maxPromptChars: 0,
            maxRequestBytes: 0,
          },
        ]),
      );
      const offered = new Set<string>();
      const offeredTimes: Record<string, number> = {};
      const excluded = (process.env.REHEARSAL_EXCLUDE ?? "").split(",").filter(Boolean);
      const minds: Record<string, Mind> = {};
      let samplePrompt = "";
      let sampleRequest: unknown;
      let messages = 0;
      const socialSpeech = (id: string, prompt: string, mind: Mind) => {
        const turn = mind.social?.turn ?? 0;
        const near = citizensSeen(prompt).find((citizen) => citizen.blocks <= HEARING)?.name;
        const line = /^- (?:\[\d+\] )?#(\d+)/m.exec(prompt)?.[1];
        const kind =
          near && line && turn % 6 === 0
            ? "share_bulletin_line"
            : near && turn % 2 === 0
              ? "say"
              : turn % 5 === 0 && !prompt.includes("Your community: none")
                ? "announce_to_community"
                : undefined;
        if (!kind) return null;
        const short = { share_bulletin_line: "share", say: "say", announce_to_community: "ann" };
        return {
          kind,
          message: `M~${short[kind]}~${id}~${++messages}~`,
          toCitizen: kind === "announce_to_community" ? null : near!,
          bulletinLine: kind === "share_bulletin_line" ? Number(line) : null,
        };
      };
      const reply = (id: string, prompt: string, schema: unknown) => {
        const s = standIn[id]!;
        s.maxPromptChars = Math.max(s.maxPromptChars, prompt.length);
        appendFileSync(join(out, "prompts.jsonl"), `${JSON.stringify({ id, prompt })}\n`);
        samplePrompt = prompt;
        for (const other of IDS)
          for (const marker of [`SECRET~${other}~`, `WHY~${other}~`]) {
            if (!prompt.includes(marker)) continue;
            if (other === id) s.ownSecretSeen += 1;
            else bump(leaks, `${id} read ${marker}`);
          }
        const own = manager!["store"].getCommunityDirectory().communityOf(id);
        const fellows = own
          ? membersOf(own).flatMap((other) => (other === id ? [] : [NAMES[other]!]))
          : undefined;
        if (String(membersNamed(prompt)?.sort()) !== String(fellows?.sort()))
          bump(leaks, `${id} was told the wrong members: ${String(membersNamed(prompt))}`);
        const heard = prompt.match(/M~[a-z_]+~[a-z_]+~\d+~/g) ?? [];
        if (heard.some((m) => !m.includes(`~${id}~`))) s.promptsWithOthersSpeech += 1;
        for (const marker of heard)
          if (!allowed.get(marker)?.has(id)) bump(leaks, `${id} read message ${marker}`);

        const enumerated = (schema as { properties: { goal: { enum: string[] } } }).properties.goal
          .enum;
        for (const name of enumerated) {
          offered.add(name);
          goal(name).offered += 1;
          bump(offeredTimes, name);
        }
        for (const gift of gifts) if (prompt.includes(gift.words)) gift.told[id] = true;
        const scripted = current(id);
        if (scripted) scripted.offered = enumerated.includes(scripted.goal);
        if (SCRIPT) {
          const step: Step = scripted ?? { goal: "rest" };
          s.answered += 1;
          bump(s.goals, step.goal);
          return JSON.stringify({
            goal: step.goal,
            priority: 0.5,
            reason: `WHY~${id}~ ${step.goal}`,
            targetCitizenId: step.target ?? null,
            targetResource: step.resource ?? null,
            targetCount: step.count ?? null,
            communication: null,
          });
        }
        if (CHOOSER === "sensible" || CHOOSER === "social") {
          const mind = (minds[id] ??= { sharing: IDS.indexOf(id) % 2 === 1 });
          const social = CHOOSER === "social" ? socialChoice(prompt, enumerated, mind) : undefined;
          const answer: Answer = social ?? sensibleChoice(prompt, enumerated, mind);
          const speech = CHOOSER === "social" ? socialSpeech(id, prompt, mind) : null;
          if (speech) bump(s.communications, speech.kind);
          s.answered += 1;
          bump(s.goals, answer.goal);
          return JSON.stringify({
            goal: answer.goal,
            priority: 0.5,
            reason: `WHY~${id}~ ${answer.goal}`,
            targetCitizenId: answer.target ?? null,
            targetResource: answer.item ?? null,
            targetCount: answer.count ?? null,
            communication: speech,
          });
        }
        const chosen = pick(enumerated.filter((name) => !excluded.includes(name)));
        bump(s.goals, chosen);
        // Targets and items only from what this prompt shows, drawn independently of the goal.
        const names = IDS.filter((o) => o !== id)
          .map((o) => NAMES[o]!)
          .filter((name) => new RegExp(`\\b${name}\\b`).test(prompt));
        const items = [...new Set(prompt.match(/[a-z]+(?:_[a-z]+)*/g) ?? [])].filter(
          (word) => fx.get(id)!.bot.registry.itemsByName[word],
        );
        const held = fx.get(id)!.items.map((i) => i.name);
        const shown = random() < 0.5 && held.length ? held : items;
        const target = names.length && random() < 0.8 ? pick(names) : null;
        const lines = prompt.match(/^\s*(\d+)[.)\]]/gm)?.length ?? 0;
        let communication: unknown = null;
        if (random() < 0.25) {
          const speech = (schema as { properties: { communication: Record<string, unknown> } })
            .properties.communication;
          // Claude nests the object inside anyOf; OpenAI does not.
          const kinds = (
            ((speech["anyOf"] as unknown[] | undefined)?.[0] ?? speech) as {
              properties: { kind: { enum: string[] } };
            }
          ).properties.kind.enum;
          const kind = pick(
            kinds.filter((k) => k !== "share_bulletin_line" || (lines && names.length)),
          );
          bump(s.communications, kind);
          const message = `M~${kind === "say" ? "say" : kind === "announce_to_community" ? "ann" : "share"}~${id}~${++messages}~`;
          communication = {
            kind,
            message,
            toCitizen:
              kind === "share_bulletin_line"
                ? pick(names)
                : kind === "say" && names.length && random() < 0.3
                  ? pick(names)
                  : null,
            bulletinLine: kind === "share_bulletin_line" ? 1 + Math.floor(random() * lines) : null,
          };
        }
        s.answered += 1;
        return JSON.stringify({
          goal: chosen,
          priority: 0.5,
          reason: `WHY~${id}~ ${chosen}`,
          targetCitizenId: target,
          targetResource: shown.length && random() < 0.7 ? pick(shown) : null,
          targetCount: random() < 0.5 ? 1 + Math.floor(random() * 3) : null,
          communication,
        });
      };
      const usage = (id: string, prompt: string, text: string) => {
        const input = Math.ceil(prompt.length / 4);
        const output = Math.ceil(text.length / 4);
        standIn[id]!.inputTokens += input;
        standIn[id]!.outputTokens += output;
        count(id, "tokensIn", input);
        count(id, "tokensOut", output);
        count(id, "modelCalls");
        return { input_tokens: input, output_tokens: output };
      };
      const failing = (id: string) =>
        !SCRIPT && id === FAILING && elapsed() >= failFrom && elapsed() < failTo;
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      const respond = (url: string, init: RequestInit): Response => {
        const headers = new Headers(init.headers);
        const key = (headers.get("authorization") ?? "").replace("Bearer ", "");
        const id = BY_KEY[key]!;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const s = standIn[id]!;
        s.maxRequestBytes = Math.max(s.maxRequestBytes, Buffer.byteLength(String(init.body)));
        sampleRequest = body;
        s.attempts += 1;
        if (failing(id)) {
          s.failedOnPurpose += 1;
          return json(500, { type: "error", error: { type: "api_error", message: "fake" } });
        }
        if (url === "https://api.openai.com/v1/responses") {
          const prompt = (body["input"] as Array<{ content: string }>)[1]!.content;
          const schema = (body["text"] as { format: { schema: unknown } }).format.schema;
          const text = reply(id, prompt, schema);
          return json(200, {
            id: `resp_${s.attempts}`,
            output_text: text,
            usage: usage(id, prompt, text),
          });
        }
        const prompt = (body["messages"] as Array<{ content: string }>)[0]!.content;
        const schema = (body["output_config"] as { format: { schema: unknown } }).format.schema;
        const text = reply(id, prompt, schema);
        return json(200, {
          id: `msg_${s.attempts}`,
          type: "message",
          role: "assistant",
          model: body["model"],
          stop_reason: "end_turn",
          content: [{ type: "text", text }],
          usage: usage(id, prompt, text),
        });
      };
      // The only "network": it answers the two provider endpoints itself and refuses everything else.
      const refusedUrls: string[] = [];
      const network = async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (
          url !== "https://api.openai.com/v1/responses" &&
          !url.startsWith("https://api.anthropic.com/v1/messages")
        ) {
          refusedUrls.push(url);
          throw new Error("network forbidden in the rehearsal");
        }
        await sleep(20);
        return respond(url, init!);
      };
      vi.stubGlobal("fetch", network);

      // ---- demo file and launch ----
      const raw = JSON.parse(readFileSync(FILE, "utf8")) as {
        runId: string;
        runMinutes: number;
        decisionCooldownSeconds: number;
        groupBuildings?: boolean;
        paidRequests: unknown;
        spend: { maxRequestsPerRun: number };
        citizens: Array<{ limits: { maxRequests: number } }>;
      };
      const perCitizenCalls = Math.ceil(DURATION / (COOLDOWN * 1000)) + 20;
      raw.runMinutes = DURATION / 60_000;
      raw.decisionCooldownSeconds = COOLDOWN;
      if (process.env.REHEARSAL_GROUP_BUILDINGS) raw.groupBuildings = true;
      raw.paidRequests = {
        ownerApprovalReference: "offline rehearsal, fake",
        maxRequests: Number(process.env.REHEARSAL_PAID_REQUESTS ?? 1_000_000),
        expiresAt: "2999-01-01T00:00:00Z",
      };
      raw.spend.maxRequestsPerRun = Math.max(raw.spend.maxRequestsPerRun, perCitizenCalls * 4);
      for (const c of raw.citizens)
        c.limits.maxRequests = Math.max(c.limits.maxRequests, perCitizenCalls);
      const demo = parseDemoConfig(JSON.stringify(raw));
      const dataDir = join(out, `data-${Date.now()}`);
      const lockDir = join(out, "locks");
      const launcherLog: string[] = [];
      const logger = {
        log: (m: string) => void (launcherLog.push(m), write(`launcher: ${m}`)),
        error: (...a: unknown[]) =>
          void (launcherLog.push(a.map(String).join(" ")), write(`launcher error: ${a.join(" ")}`)),
      };
      const launch = async () => {
        const proc = new FakeProcess();
        segment += 1;
        await runDemo({
          demo,
          env: { ...env, SIM_TICK_MS: String(PACE) },
          paidApproval: demo.runId,
          dataDir,
          claudeTransports: (gate) => liveClaudeTransportFactory(gate, network as typeof fetch),
          bodyFactory: (options) => {
            const fixture = bodiesByName.get(options.username)!;
            const body = new MinecraftBody({ ...options, reconnect: false, lockDir });
            body.connect = async () => {
              const internal = body as unknown as { bindBot(b: unknown): void; bot: unknown };
              internal.bindBot(fixture.bot);
              internal.bot = fixture.bot;
              // The server's command list, so directed speech (/tell) is available as it is on Paper.
              (fixture.bot["_client"] as EventEmitter).emit("declare_commands", {
                rootIndex: 0,
                nodes: [
                  { flags: { command_node_type: 0 }, children: [1] },
                  { flags: { command_node_type: 1 }, extraNodeData: { name: "tell" } },
                ],
              });
              // A citizen stopped while dead joins onto the death screen, as on a real server.
              fixture.bot.emit(dead.has(options.citizenId!) ? "death" : "spawn");
              return ok({ username: options.username }, 0);
            };
            const disconnect = body.disconnect.bind(body);
            body.disconnect = async (reason?: string) => {
              await disconnect(reason);
              // A real reconnect has a new client; drop this body's listeners from the reused fake one.
              fixture.bot.removeAllListeners();
            };
            return body;
          },
          proc,
          logger,
          ensurePaper: async () => ({
            ready: true,
            spawned: false,
            keptRunning: false,
            stop: async () => undefined,
          }),
          startDashboard: async (started) => {
            manager = started;
            started["events"].on(observe);
            return { url: "none", close: async () => undefined };
          },
        });
        return proc;
      };

      // ---- the world's own clock ----
      let tick = 0;
      let wasNight = false;
      const busy = new Map<string, { since: number; what: string }>();
      const injections = (
        [
          [0.12, "citizen_atlas"],
          [0.32, "citizen_ava"],
          [0.55, "citizen_maya"],
          [0.8, "citizen_theo"],
        ] as Array<[number, string]>
      ).filter(([, id]) => !SCRIPT && IDS.includes(id));
      let secretsPlanted = false;
      const shelterSnapshots: string[] = [];
      const clock = setInterval(() => {
        try {
          tick += 1;
          layOutLand();
          const t = elapsed();
          const timeOfDay = timeOfDayNow();
          if (timeOfDay >= 13_188 && !wasNight) truth.nights += 1;
          wasNight = timeOfDay >= 13_188;
          for (const bot of bots()) {
            bot.time.timeOfDay = timeOfDay;
            bot.time.age = Math.floor(t / 50);
          }
          if (tick % Math.max(1, Math.floor(TICKS / 40)) === 0)
            for (const bot of bots()) bot.food = Math.max(1, bot.food - 1);
          if (tick % 40 === 0) {
            replenish(false);
            for (const [name, cx] of [
              ["cow", 3],
              ["sheep", 33],
              ["sheep", 3],
              ["pig", 33],
            ] as const)
              if (
                [...mobs.values()].filter(
                  (m) =>
                    m.type === "animal" && Math.hypot(m.position.x - cx, m.position.z - 15) < 12,
                ).length < 3
              )
                addMob(name, "animal", cx + random() * 4 - 2, 15, 1e12);
          }
          // As in the game: monsters come in the dark, and zombies burn once the sun is up.
          const dark = ZOMBIES === "always" || (timeOfDay >= 13_188 && timeOfDay <= 23_460);
          if (tick % 20 === 10 && dark && ZOMBIES !== "none" && (!SCRIPT || SCRIPT.zombies)) {
            const near = fx.get(pick(IDS))!.bot.entity.position;
            truth.zombies += 1;
            // Not closer than 24 blocks, and from any side: from one side only, a fleeing citizen is driven for miles.
            const side = random() * Math.PI * 2;
            addMob(
              "zombie",
              "hostile",
              near.x + 24 * Math.cos(side),
              near.z + 24 * Math.sin(side),
              60_000,
            );
          }
          for (const mob of [...mobs.values()]) {
            if (mob.type !== "hostile") continue;
            if (t > mob.until || !dark) {
              removeMob(mob.id, false);
              continue;
            }
            const victim = IDS.filter((id) => !dead.has(id)).sort(
              (a, b) =>
                mob.position.distanceTo(fx.get(a)!.bot.entity.position) -
                mob.position.distanceTo(fx.get(b)!.bot.entity.position),
            )[0];
            if (!victim) continue;
            const at = fx.get(victim)!.bot.entity.position;
            const d = mob.position.distanceTo(at);
            if (d <= 2.5 && inTheOpen(mob.position, at)) {
              if (!EASY && tick % 3 !== 0) continue;
              truth.zombieHits += 1;
              hurt(victim, EASY ? 2.5 : 1, mob);
              continue;
            }
            const stop = route(mob.position, at).slice(
              0,
              Math.floor((2.3 * PACE) / 1000 + random()),
            );
            const [x, y, z] = stop.at(-1) ?? [];
            if (x !== undefined) Object.assign(mob.position, { x: x + 0.5, y, z: z! + 0.5 });
          }
          // Natural regeneration when fed.
          if (tick % 8 === 0)
            for (const bot of bots())
              if (bot.health > 0 && bot.health < 20 && bot.food > 10) {
                bot.health = Math.min(20, bot.health + 1);
                bot.emit("health");
              }
          while (injections.length && t >= injections[0]![0] * DURATION) {
            const [, id] = injections[0]!;
            if (!die(id, "injected")) break;
            injections.shift();
          }
          if (!manager || !manager["running"]) return;
          if (!secretsPlanted) {
            secretsPlanted = true;
            const store = manager["store"];
            for (const id of IDS) {
              const event = createEvent(
                "TaskCompleted",
                { summary: `SECRET~${id}~`, visibility: { class: "actor_private" } },
                id,
              );
              store.appendEvent(event);
              store.addMemory(
                {
                  id: `secret-${id}`,
                  citizenId: id,
                  kind: "episodic",
                  content: `SECRET~${id}~`,
                  importance: 1,
                  createdAt: new Date().toISOString(),
                },
                { sourceEventId: event.id },
              );
            }
          }
          for (const [id, citizen] of manager["citizens"]) {
            const c = perCitizen[id]!;
            const now = busy.get(id);
            if (!citizen.busy) {
              busy.delete(id);
              continue;
            }
            const what = `${citizen.lastPlan?.action} ${citizen.lastPlan?.task}`;
            if (!now || now.what !== what) busy.set(id, { since: Date.now(), what });
            else if (Date.now() - now.since > c.maxBusyMs) {
              c.maxBusyMs = Date.now() - now.since;
              c.maxBusyWhat = what;
            }
          }
        } catch (error) {
          bump(crashes, `rehearsal world clock: ${String(error)}`);
        }
      }, PACE);

      const stores: Record<string, unknown> = {};
      const inspectStore = () => {
        shelterSnapshots.length = 0;
        const store = manager!["store"];
        for (const id of IDS) {
          const texts = [
            ...store.getMemories(id, 1000).map((m) => m.content),
            ...store.listPersistentFacts(id, 1000).map((f) => f.content),
          ].join("\n");
          for (const other of IDS)
            if (other !== id && texts.includes(`SECRET~${other}~`))
              bump(leaks, `store: ${id} holds secret of ${other}`);
          community[id] = store.getCommunityDirectory().communityOf(id) ?? undefined;
          const settlement = community[id] ? manager!["store"].getSettlement() : undefined;
          stores[id] = {
            community: community[id],
            status: store.getCitizen(id)?.status,
            memoriesReadable: store.getMemories(id, 1000).length,
            memoriesStored: (
              store.db.prepare("SELECT count(*) n FROM memories WHERE citizen_id = ?").get(id) as {
                n: number;
              }
            ).n,
            inventory: fx
              .get(id)!
              .items.map((i) => `${i.name}:${i.count}`)
              .join(","),
            placed: fx.get(id)!.stats.placed.reduce<Record<string, number>>((m, p) => {
              bump(m, p.name);
              return m;
            }, {}),
            dug: fx.get(id)!.stats.digs.length,
            globalShelterComplete: settlement?.shelterComplete,
          };
        }
        const projects = store.db
          .prepare(
            `SELECT citizen_id, project_json FROM citizen_construction_projects UNION ALL
             SELECT citizen_id || ' for its group', project_json FROM community_building_projects`,
          )
          .all() as Array<{ citizen_id: string; project_json: string }>;
        for (const row of projects) {
          const project = JSON.parse(row.project_json) as Record<string, unknown> & {
            session?: { failures?: unknown };
          };
          shelterSnapshots.push(
            `${row.citizen_id} ${String(project["blueprintId"])} ${String(project["status"])} ` +
              `placed=${String(project["placed"])}/${String(project["total"])} ` +
              `failures=${JSON.stringify(project.session?.failures)}`,
          );
        }
      };

      let exitCodes: number[] = [];
      try {
        const first = await launch();
        while (elapsed() < DURATION * 0.6 && !scriptEnded()) await sleep(PACE);
        inspectStore();
        const stopAt = Date.now();
        first.emit("SIGINT", "SIGINT");
        exitCodes = [await first.exited];
        const stopMs = Date.now() - stopAt;
        manager = undefined;
        busy.clear();
        open.clear();
        await sleep(3_000);
        const second = await launch();
        let ended = false;
        void second.exited.then((code) => {
          exitCodes.push(code);
          ended = true;
        });
        let lastLook = 0;
        while (!ended && elapsed() < DURATION + 120_000) {
          if (manager?.["running"]) {
            // Last look while the database is still open.
            if (elapsed() > DURATION * 0.9 && elapsed() > lastLook + 5_000) {
              lastLook = elapsed();
              inspectStore();
            }
          }
          if (scriptEnded() && manager?.["running"] && !ended) {
            inspectStore();
            second.emit("SIGINT", "SIGINT");
            await second.exited;
          }
          await sleep(250);
        }
        if (!ended) bump(crashes, "the resumed run did not stop at its end time");
        clearInterval(clock);

        const database = join(dataDir, demo.runId, "civilization.sqlite");
        const report = runReport(database);
        writeFileSync(join(out, "run-report.txt"), report);
        writeFileSync(join(out, "sample-prompt.txt"), samplePrompt);
        writeFileSync(join(out, "sample-request.json"), JSON.stringify(sampleRequest, null, 2));

        // ---- report against what happened ----
        const sections = report.split(/^## /m);
        const comparison = Object.fromEntries(
          IDS.map((id) => {
            const section = sections.find((s) => s.startsWith(NAMES[id]!)) ?? "";
            const line = (label: string) =>
              section.split("\n").find((l) => l.startsWith(label)) ?? "";
            const number = (label: string) =>
              Number(line(label).slice(label.length).match(/\d+/)?.[0] ?? 0);
            const last = byLaunch[segment - 1]?.[id] ?? {};
            const whole = (what: string) =>
              byLaunch.reduce((total, l) => total + (l?.[id]?.[what] ?? 0), 0);
            const row = (reported: number, what: string) => ({
              reported,
              lastLaunch: last[what] ?? 0,
              wholeRun: whole(what),
            });
            const tokens = line("Tokens:").match(/(\d+) in, (\d+) out/);
            return [
              id,
              {
                decisions: row(number("Decisions by the model:"), "decisions"),
                actionsOk: row(number("Physical actions succeeded:"), "actionsOk"),
                actionsFailed: row(number("Physical actions failed, by code:"), "actionsFailed"),
                deaths: row(number("Deaths:"), "deaths"),
                conversations: row(number("Conversations started:"), "conversations"),
                modelCalls: row(number("Model calls:"), "modelCalls"),
                tokensIn: row(Number(tokens?.[1] ?? 0), "tokensIn"),
                tokensOut: row(Number(tokens?.[2] ?? 0), "tokensOut"),
                modelLine: line("Model calls:"),
                costLine: line("Cost:"),
              },
            ];
          }),
        );
        for (const contents of world.chests.values())
          for (const [name, held] of Object.entries(contents)) bump(truth.inChests, name, held);
        const summary = {
          settings: {
            TICKS,
            PACE,
            COOLDOWN,
            SEED,
            ZOMBIES,
            CHOOSER,
            excluded,
            minutes: DURATION / 60_000,
          },
          wallSeconds: Math.round(elapsed() / 1000),
          exitCodes,
          stopMs,
          launches: segment,
          offeredGoals: [...offered],
          offeredTimes,
          gifts,
          neverChosen: [...offered].filter((g) => !goals[g]?.chosen),
          goals,
          perCitizen,
          failuresBySource: Object.fromEntries(
            Object.entries(failuresBySource)
              .filter(([, n]) => n >= 10)
              .sort((a, b) => b[1] - a[1]),
          ),
          standIn,
          truth,
          speechDelivered: speech,
          communicationRefused,
          leaks,
          crashes,
          rejections,
          refusedUrls,
          eventCounts,
          shelters: built,
          constructionProjects: shelterSnapshots,
          finalState: stores,
          reportComparison: comparison,
          script: SCRIPT ? plan : undefined,
          accounting: launcherLog.filter((l) => l.startsWith("Model accounting")),
        };
        writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
        real.log(`Rehearsal output: ${out}`);

        expect(exitCodes).toEqual([0, 0]);
        expect(leaks).toEqual({});
        expect(gifts.filter((gift) => !gift.arrived)).toEqual([]);
        expect(refusedUrls).toEqual([]);
      } finally {
        clearInterval(clock);
        process.off("unhandledRejection", onRejection);
        await manager?.stop();
        await stopFastClock?.();
        setNavigationBackend(createNavigationBackend("pathfinder"));
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    },
    DURATION + 300_000,
  );
});
