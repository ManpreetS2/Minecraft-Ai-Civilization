/**
 * Runs the demo itself (runDemo: manager, planner, memory, run record, report, stop and resume) with real bodies on a
 * throwaway Paper server, and fixed choices in place of the models. Started by scripts/smoke/run-demo-rehearsal.sh, which
 * makes the folder and deletes it afterwards. No model, no provider and no paid request: `fetch` answers the two provider
 * addresses itself and refuses everything else.
 *
 * `local` is the free solo run instead: a model of this PC's own Ollama chooses, nothing is staged. That way does
 * not use `fetch`, which refuses everything then.
 *
 * The choices are test code. They say nothing about what a model would choose and must never become citizen behaviour.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { addOperatorNote, runReport, type AgentManager } from "@civ/agent-core";
import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
import { resolveFromRoot, type SimEvent } from "@civ/shared";
import { startDashboardServer } from "../http-server.js";
import { ensurePaper } from "../paper.js";
import type { ProcessLike } from "../signals.js";
import { parseDemoConfig, rosterFor, type DemoConfig } from "./config.js";
import { copyConsoleTo } from "./console-log.js";
import { placeCitizens } from "./place.js";
import { runDemo } from "./run-demo.js";

/** One choice, given again until it worked `times` (1), the citizen `holds` that much, or it ended `tries` (4) times. */
export type Step = {
  goal: string;
  target?: string;
  /** An item name, or a pattern: the first item held that matches. */
  resource?: string | RegExp;
  count?: number;
  say?: "say" | "announce_to_community";
  times?: number;
  tries?: number;
  holds?: [RegExp, number];
  /** Passed over by day, and waited for until `night`. */
  night?: boolean;
  /** Not before this share of the run has passed. */
  after?: number;
  /** Given up once this share of the run has passed. */
  until?: number;
};

const SOLO: Step[] = [
  { goal: "eat", tries: 1 },
  { goal: "sleep", tries: 1 },
  { goal: "gather_wood", holds: [/_log$/, 6], tries: 6 },
  { goal: "craft_tools", resource: "wooden_pickaxe" },
  { goal: "craft_tools", resource: "flying_carpet", tries: 1 },
  { goal: "mine_stone", holds: [/^cobblestone$/, 11], tries: 8 },
  { goal: "craft_tools", resource: "stone_pickaxe" },
  { goal: "craft_tools", resource: "stone_sword" },
  { goal: "gather_food", tries: 2 },
  { goal: "eat", tries: 1 },
  { goal: "build_shelter", times: 20, tries: 30, until: 0.65 },
  { goal: "deposit", resource: /^cobblestone$/, count: 4, tries: 2 },
  { goal: "withdraw", resource: "cobblestone", count: 2, tries: 2 },
  { goal: "craft_tools", resource: "white_bed", tries: 1 },
  { goal: "eat", after: 0.7, tries: 3 },
  { goal: "sleep", night: true, tries: 5 },
  { goal: "build_shelter", times: 20, tries: 30 },
  { goal: "farm", tries: 2 },
];
const DUEL: Record<string, Step[]> = {
  citizen_atlas: [
    { goal: "attack_citizen", target: "Nobody", tries: 1 },
    { goal: "gather_wood", holds: [/_log$/, 6], tries: 5, say: "say" },
    { goal: "give_item", target: "Theo", resource: /_log$/, count: 2, say: "say" },
    { goal: "invite_citizen", target: "Theo", tries: 2, say: "announce_to_community" },
    { goal: "craft_tools", resource: "wooden_sword" },
    { goal: "attack_citizen", target: "Theo", after: 0.5, times: 4, tries: 12, say: "say" },
    { goal: "gather_food" },
    { goal: "build_shelter", tries: 8 },
  ],
  citizen_theo: [
    { goal: "give_item", target: "Atlas", resource: "diamond", count: 1, tries: 1 },
    { goal: "gather_wood", holds: [/_log$/, 5], tries: 5, say: "announce_to_community" },
    { goal: "craft_tools", resource: "wooden_pickaxe" },
    { goal: "give_item", target: "Atlas", resource: /_log$|_planks$/, count: 1, say: "say" },
    { goal: "mine_stone", holds: [/^cobblestone$/, 4], tries: 4, say: "announce_to_community" },
    // Stays with the other for the fight, then changes sides.
    { goal: "give_item", target: "Atlas", resource: /_log$|dirt$/, after: 0.5, times: 3, tries: 5 },
    { goal: "leave_community", after: 0.65, tries: 1 },
    { goal: "join_community", target: "Atlas", tries: 1 },
    { goal: "gather_food", tries: 3, say: "say" },
    { goal: "build_shelter", tries: 12 },
  ],
};
/** What follows the list, in turn. */
const AFTER = ["gather_food", "explore", "gather_wood", "mine_stone", "eat", "explore"];

type Running = { step: Step; ended: number; ok: number; results: string[]; from: number };

/** Chooses for one citizen from its list and its own prompt. */
export class StandIn {
  readonly done: Running[] = [];
  private now?: Running;
  private next = 0;
  private extra = 0;
  constructor(private readonly steps: Step[]) {}

  /** The end of an action that a choice of this citizen started. */
  ended(goal: string, result: string, ok: boolean): void {
    if (this.now?.step.goal !== goal) return;
    this.now.ended += 1;
    this.now.results.push(result);
    if (ok) this.now.ok += 1;
  }

  choose(prompt: string, offered: readonly string[], share: number): Step {
    const held = [...(/^Inventory: (.*)$/m.exec(prompt)?.[1] ?? "").matchAll(/(\w+) x(\d+)/g)].map(
      ([, name, n]) => ({ name: name!, count: Number(n) }),
    );
    const night = /^- Time of day: .*night/m.test(prompt);
    const over = ({ step, ended, ok }: Running) =>
      share > (step.until ?? 1) ||
      ended >= (step.tries ?? 4) ||
      (step.holds
        ? held.reduce((n, i) => n + (step.holds![0].test(i.name) ? i.count : 0), 0) >= step.holds[1]
        : ok >= (step.times ?? 1));
    if (this.now && (over(this.now) || (this.now.step.night && !night))) this.now = undefined;
    while (!this.now && this.next < this.steps.length) {
      const step = this.steps[this.next]!;
      if ((step.night && !night) || share < (step.after ?? 0)) break;
      this.next += 1;
      const running = { step, ended: 0, ok: 0, results: [], from: share } as Running;
      this.done.push(running);
      if (!offered.includes(step.goal)) running.results.push("not offered");
      else if (!step.holds || !over(running)) this.now = running;
    }
    const step = this.now?.step ?? { goal: AFTER[this.extra++ % AFTER.length]! };
    const { resource } = step as Step;
    return {
      ...step,
      resource:
        resource instanceof RegExp ? held.find((i) => resource.test(i.name))?.name : resource,
    };
  }
}

class PretendProcess extends EventEmitter implements ProcessLike {
  exitCode: number | string | null | undefined;
  private done!: (code: number) => void;
  readonly exited = new Promise<number>((resolve) => (this.done = resolve));
  exit(code?: number): void {
    this.done(code ?? 0);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex -- colour codes of the server console
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

/** Shared with the body test course: ends only the server whose command line holds this folder's random word. */
const { killOwnServer } = (await import(
  new URL("../../../../packages/agent-core/src/testing/body-course-run.ts", import.meta.url).href
)) as { killOwnServer(dir: string): number };

class PaperServer {
  private java?: ChildProcess;
  private text = "";
  private queue: Promise<unknown> = Promise.resolve();
  gone?: string;
  constructor(
    private readonly dir: string,
    private readonly log: (kind: string, data: unknown) => void,
  ) {}

  private alive = () =>
    Boolean(this.java && this.java.exitCode === null && this.java.signalCode === null) &&
    !this.gone;

  async start(): Promise<void> {
    const token = `civ-body-course-${randomUUID()}`;
    writeFileSync(join(this.dir, "server-token.txt"), token);
    this.java = spawn(
      "java",
      [`-Dciv.course=${token}`, "-Xms1G", "-Xmx2G", "-jar", "paper.jar", "--nogui"],
      { cwd: join(this.dir, "server"), stdio: ["pipe", "pipe", "pipe"] },
    );
    this.java.once("error", (error) => (this.gone = `the server did not start: ${error.message}`));
    this.java.once("exit", (code) => (this.gone ??= `the server stopped (exit code ${code})`));
    this.java.stdin?.on("error", () => undefined);
    let ready = false;
    const hear = (data: Buffer) => {
      const text = plain(data.toString());
      this.text = (this.text + text).slice(-100_000);
      ready ||= /Done \(/.test(this.text);
      for (const line of text.split("\n"))
        if (line.trim()) this.log("server", line.trim().slice(0, 1500));
    };
    this.java.stdout?.on("data", hear);
    this.java.stderr?.on("data", hear);
    for (const end = Date.now() + 240_000; !ready && !this.gone && Date.now() < end;)
      await sleep(100);
    if (!ready) throw new Error(this.gone ?? "the server was not ready within 4 minutes");
  }

  /** One question at a time: an answer does not say which command it belongs to. */
  ask(line: string, answer: RegExp, ms = 8_000): Promise<RegExpMatchArray | null> {
    const run = async () => {
      if (!this.alive()) return null;
      this.text = "";
      this.java!.stdin!.write(`${line}\n`);
      let match: RegExpMatchArray | null = null;
      for (const end = Date.now() + ms; !match && this.alive() && Date.now() < end;) {
        await sleep(25);
        match = this.text.match(answer);
        if (!match && /<--\[HERE\]|No (player|entity) was found/.test(this.text)) break;
      }
      this.log("command", { line, answered: Boolean(match) });
      return match;
    };
    const answered = this.queue.then(run, run);
    this.queue = answered;
    return answered;
  }

  async must(line: string, answer: RegExp, ms?: number): Promise<RegExpMatchArray> {
    const match = await this.ask(line, answer, ms);
    if (!match) throw new Error(`the server did not confirm: ${line}`);
    return match;
  }

  async stop(): Promise<number> {
    if (this.alive()) {
      this.java!.stdin?.write("stop\n");
      for (const end = Date.now() + 45_000; this.alive() && Date.now() < end;) await sleep(100);
    }
    return killOwnServer(this.dir);
  }
}

/** What the server itself says about a citizen now. */
async function serverView(server: PaperServer, name: string) {
  const read = async (path: string) =>
    (
      await server.ask(`data get entity ${name} ${path}`, /entity data: (.*)|Found no elements/)
    )?.[1]?.slice(0, 4_000);
  const items = (await read("Inventory")) ?? "";
  const held: Record<string, number> = {};
  for (const [, slot] of items.matchAll(/\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
    const id = /id: "minecraft:(\w+)"/.exec(slot!)?.[1];
    if (id) held[id] = (held[id] ?? 0) + Number(/count: (\d+)/.exec(slot!)?.[1] ?? 1);
  }
  return {
    pos: (await read("Pos"))?.replace(/(\.\d)\d*d/g, "$1"),
    health: await read("Health"),
    food: await read("foodLevel"),
    held,
  };
}

/** The runbook's section 3: connect, move, clear, check. */
async function place(server: PaperServer, demo: DemoConfig, env: Record<string, string>) {
  const proc = new PretendProcess();
  await placeCitizens({ demo, env, proc, logger: console });
  const names = rosterFor(demo).map((c) => c.citizenName);
  const [, x, z] = await server.must(
    "locate biome minecraft:forest",
    /is at \[(-?\d+), ?-?\d+, ?(-?\d+)\]/,
    60_000,
  );
  await server.must("gamerule keep_inventory false", /keep_inventory/i);
  await server.must("difficulty peaceful", /difficulty/i);
  await server.must("time set day", /Set the time/i);
  for (const [index, name] of names.entries()) {
    let there = false;
    for (let i = 0; i < 60 && !there; i++) {
      const column = [
        Number(x) + index * 18 + (i % 7) * 3 + 0.5,
        Number(z) + Math.floor(i / 7) * 3 + 0.5,
      ];
      if (i === 0) {
        // It hangs in the air until the ground there is loaded.
        await server.ask(`effect give ${name} minecraft:slow_falling 60`, /Applied|Unable/i);
        await server.must(`tp ${name} ${column[0]} 160 ${column[1]}`, /Teleported/);
        await sleep(6_000);
      }
      there = Boolean(
        await server.ask(
          `execute positioned ${column[0]} 0 ${column[1]} positioned over motion_blocking_no_leaves ` +
            `if block ~ ~-1 ~ minecraft:grass_block run tp ${name} ~ ~ ~`,
          /Teleported/,
          1_000,
        ),
      );
    }
    if (!there) throw new Error(`no dry ground found for ${name}`);
    await sleep(1_500);
    await server.ask(`execute at ${name} run spawnpoint ${name} ~ ~ ~`, /spawn point/i);
    await server.ask(`effect clear ${name}`, /Removed/i);
    await server.ask(`clear ${name}`, /Removed|No items/i);
    await server.ask(`effect give ${name} minecraft:instant_health 1 5`, /Applied|Unable/i);
    await server.ask(`effect give ${name} minecraft:saturation 1 20`, /Applied|Unable/i);
    console.log(`${name} starts: ${JSON.stringify(await serverView(server, name))}`);
  }
  proc.emit("SIGINT", "SIGINT");
  console.log(`Placement ended with ${await proc.exited}`);
  await server.must("difficulty easy", /difficulty/i);
  await server.must("time set day", /Set the time/i);
  return names;
}

export type RehearsalOptions = {
  dir: string;
  out: string;
  port: number;
  dashboardPort: number;
  kind: "solo" | "duel" | "local";
  /** Another model of this PC's Ollama than the one in the example file. */
  model?: string;
  minutes: number;
  cooldownSeconds: number;
};

export async function runServerRehearsal(options: RehearsalOptions): Promise<number> {
  const { out, kind, minutes } = options;
  const t0 = Date.now();
  mkdirSync(out, { recursive: true });
  const log = (type: string, data: unknown) =>
    appendFileSync(
      join(out, "facts.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), type, data })}\n`,
    );
  if (!(await portIsFree(options.port)) || !(await portIsFree(options.dashboardPort)))
    throw new Error("a port of the rehearsal is in use; nothing was started");

  // ---- the demo file, with this run's length and a pretend approval ----
  const local = kind === "local";
  const example = { solo: "solo", duel: "1v1", local: "solo-local" }[kind];
  const file = resolveFromRoot(`demo/demo-${example}.example.json`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> & {
    spend: { maxRequestsPerRun: number };
    citizens: Array<{ limits: { maxRequests: number }; model: string; host: string }>;
  };
  raw.runId = `rehearsal-${kind}`;
  raw.runMinutes = minutes;
  raw.decisionCooldownSeconds = options.cooldownSeconds;
  raw.spend.maxRequestsPerRun = 1000;
  if (local) raw.citizens[0]!.model = options.model ?? raw.citizens[0]!.model;
  else {
    raw.paidRequests = {
      ownerApprovalReference: "rehearsal, nothing is sent",
      maxRequests: 1000,
      expiresAt: new Date(t0 + 3_600_000).toISOString(),
    };
    for (const c of raw.citizens) c.limits.maxRequests = 500;
  }
  const demo = parseDemoConfig(JSON.stringify(raw));
  const keys = new Map(
    demo.citizens.map((c) => [
      `${c.family === "claude" ? "sk-ant-api03-" : ""}synthetic-${c.citizenId}`,
      c,
    ]),
  );
  // Nothing of this computer's own environment: no key can get in.
  const env: Record<string, string> = {
    MINECRAFT_HOST: "127.0.0.1",
    MINECRAFT_PORT: String(options.port),
    MINECRAFT_AUTH_MODE: "offline",
    DASHBOARD_HOST: "127.0.0.1",
    DASHBOARD_PORT: String(options.dashboardPort),
    ...Object.fromEntries([...keys].map(([key, c]) => [c.credential.env, key])),
  };

  // ---- the stand-ins ----
  const minds = new Map(
    demo.citizens.map((c) => [
      c.citizenId,
      new StandIn(kind === "solo" ? SOLO : (DUEL[c.citizenId] ?? [])),
    ]),
  );
  const leaks: string[] = [];
  const refused: string[] = [];
  let started = 0;
  let said = 0;
  const share = () => (started ? (Date.now() - started) / (minutes * 60_000) : 0);
  const reply = (id: string, prompt: string, schema: unknown) => {
    // A reason, and words for one's own group, are private to the citizen that gave them.
    for (const c of demo.citizens)
      if (c.citizenId !== id && new RegExp(`(WHY|GROUP)~${c.citizenId}~`).test(prompt))
        leaks.push(`${id} read private words of ${c.citizenId}`);
    const offered = (schema as { properties: { goal: { enum: string[] } } }).properties.goal.enum;
    const step = minds.get(id)!.choose(prompt, offered, share());
    log("prompt", { id, prompt, offered });
    log("choice", { id, goal: step.goal, target: step.target, resource: step.resource });
    return JSON.stringify({
      goal: step.goal,
      priority: 0.5,
      reason: `WHY~${id}~ ${step.goal}`,
      targetCitizenId: step.target ?? null,
      targetResource: step.resource ?? null,
      targetCount: step.count ?? null,
      communication: step.say
        ? {
            kind: step.say,
            message: `${step.say === "say" ? "ALOUD" : "GROUP"}~${id}~${++said}`,
            toCitizen: null,
            bulletinLine: null,
          }
        : null,
    });
  };
  const realFetch = globalThis.fetch;
  const pretendProvider = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const key =
      headers.get("x-api-key") ?? (headers.get("authorization") ?? "").replace("Bearer ", "");
    const id = keys.get(key)?.citizenId;
    const gpt = url === "https://api.openai.com/v1/responses";
    if (!id || !(gpt || url.startsWith("https://api.anthropic.com/v1/messages"))) {
      refused.push(url);
      throw new Error("no network in the rehearsal");
    }
    await sleep(1_500);
    const body = JSON.parse(String(init!.body)) as {
      model: string;
      input: Array<{ content: string }>;
      messages: Array<{ content: string }>;
      text: { format: { schema: unknown } };
      output_config: { format: { schema: unknown } };
    };
    const prompt = gpt ? body.input[1]!.content : body.messages[0]!.content;
    const text = reply(id, prompt, (gpt ? body.text : body.output_config).format.schema);
    const usage = { input_tokens: prompt.length >> 2, output_tokens: text.length >> 2 };
    return new Response(
      JSON.stringify(
        gpt
          ? { id: randomUUID(), output_text: text, usage }
          : {
              id: randomUUID(),
              type: "message",
              role: "assistant",
              model: body.model,
              stop_reason: "end_turn",
              content: [{ type: "text", text }],
              usage,
            },
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  globalThis.fetch = pretendProvider as typeof fetch;

  const server = new PaperServer(options.dir, log);
  const dataDir = join(out, "data");
  const database = join(dataDir, demo.runId, "civilization.sqlite");
  const closeLog = copyConsoleTo({
    path: join(dataDir, demo.runId, "console.log"),
    secrets: [...keys.keys()],
  });
  let proc = new PretendProcess();
  let manager: AgentManager | undefined;
  const stopEarly = (signal: string) => {
    console.log(`Stopped early (${signal})`);
    void server.stop().finally(() => process.exit(2));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const)
    process.on(signal, stopEarly);
  const rejections: string[] = [];
  process.on("unhandledRejection", (reason) => rejections.push(String(reason)));

  try {
    await server.start();
    const names = await place(server, demo, env);
    const nameOf = (id: string) => rosterFor(demo).find((c) => c.citizenId === id)!.citizenName;

    const doing = new Map<string, string>();
    let deaths = 0;
    const observe = (event: SimEvent) => {
      const id = event.citizenId;
      const p = event.payload as Record<string, unknown>;
      if (!/Perception|Heartbeat|Observed/.test(event.type))
        log("event", { type: event.type, id, p });
      if (event.type === "CitizenDied") deaths += 1;
      if (!id) return;
      if (event.type === "TaskStarted")
        doing.set(id, p.source === "llm" ? String(p.goal) : `(${String(p.source)})`);
      if (event.type === "TaskCompleted" || event.type === "TaskFailed") {
        const goal = doing.get(id) ?? "";
        const ok = event.type === "TaskCompleted";
        minds.get(id)?.ended(goal, ok ? "ok" : `${String(p.code)}: ${String(p.error)}`, ok);
        void serverView(server, nameOf(id)).then((facts) =>
          log("after", { id, goal, task: p.task, ok, code: p.code, facts }),
        );
      }
    };
    const launch = async () => {
      proc = new PretendProcess();
      const mine = proc;
      await runDemo({
        demo,
        env,
        paidApproval: local ? undefined : demo.runId,
        dataDir,
        claudeTransports: (gate) =>
          liveClaudeTransportFactory(gate, pretendProvider as typeof fetch),
        proc: mine,
        logger: console,
        ensurePaper: (config, hooks) => ensurePaper(config, undefined, hooks),
        startDashboard: (next, host, port) => {
          manager = next;
          next.events.on(observe);
          return startDashboardServer(next, host, port);
        },
      });
      return mine;
    };
    /** A change from the console, written down as the runbook asks. */
    const intervene = async (line: string, answer: RegExp) => {
      const ok = Boolean(await server.ask(line, answer));
      addOperatorNote(database, `${line}${ok ? "" : " (not confirmed)"}`);
    };

    let over: number | undefined;
    const follow = (running: PretendProcess) => {
      over = undefined;
      void running.exited.then((code) => (over = code));
    };
    // runDemo returns once the citizens are up, or once a failed start has ended.
    follow(await launch());
    started = Date.now();
    if (!manager?.["running"]) throw new Error("the demo did not start");
    const page = await realFetch(`http://127.0.0.1:${options.dashboardPort}/`);
    console.log(`Dashboard answered ${page.status}`);

    const exits: number[] = [];
    const stops: number[] = [];
    let restarted = false;
    let dark = false;
    let met = 0;
    let fed = false;
    let killed = false;
    while (over === undefined && share() < 1.2 && !server.gone) {
      await sleep(5_000);
      if (over !== undefined) break;
      for (const name of names) log("server_view", { name, ...(await serverView(server, name)) });
      if (!local && !restarted && share() > 0.35) {
        restarted = true;
        const from = Date.now();
        proc.emit("SIGINT", "SIGINT");
        exits.push(await proc.exited);
        stops.push(Date.now() - from);
        manager = undefined;
        await sleep(1_000);
        const online = await server.ask("list", /There are (\d+) of/);
        console.log(`After the stop the server has ${online?.[1]} players online`);
        follow(await launch());
      }
      if (kind === "duel" && met < 4 && share() > 0.5 + met * 0.03) {
        met += 1;
        const near = await server.ask(
          "execute as Atlas at @s if entity @a[name=Theo,distance=..6]",
          /Test (passed|failed)/i,
        );
        if (!/passed/i.test(near?.[0] ?? ""))
          await intervene("execute at Atlas run tp Theo ~2 ~ ~", /Teleported/);
      }
      if (kind === "solo" && !fed && share() > 0.65) {
        fed = true;
        // Whether it can eat and sleep must not hang on finding a pig and three sheep in twelve minutes.
        await intervene("give Atlas minecraft:bread 4", /Gave/i);
        await intervene("give Atlas minecraft:white_bed", /Gave/i);
        await intervene("effect give Atlas minecraft:hunger 15 100", /Applied/i);
      }
      if (kind === "duel" && !killed && share() > 0.8) {
        killed = true;
        // The way back after a death is part of the demo, whether or not the fight led to one.
        if (!deaths)
          await intervene("damage Theo 100 minecraft:player_attack by Atlas", /Applied/i);
      }
      if (!local && !dark && share() > 0.6) {
        dark = true;
        await intervene("time set 12600", /Set the time/i);
      }
    }
    if (over === undefined) throw new Error(server.gone ?? "the demo did not stop at its end time");
    exits.push(over);
    await sleep(1_500);
    const online = await server.ask("list", /There are (\d+) of/);

    // ---- the server's own books, written when a player leaves ----
    const world = join(options.dir, "server", "rehearsal-world");
    const users = JSON.parse(
      readFileSync(join(options.dir, "server", "usercache.json"), "utf8"),
    ) as Array<{ name: string; uuid: string }>;
    const books = Object.fromEntries(
      users
        .filter((u) => names.includes(u.name))
        .map((u) => {
          const path = [join(world, "stats"), join(world, "players", "stats")]
            .map((folder) => join(folder, `${u.uuid}.json`))
            .find(existsSync);
          return [u.name, path ? (JSON.parse(readFileSync(path, "utf8")) as unknown) : undefined];
        }),
    );
    const report = runReport(database);
    writeFileSync(join(out, "report.txt"), report);
    const steps = Object.fromEntries(
      [...minds].map(([id, mind]) => [
        id,
        mind.done.map(
          ({ step, results, from }) =>
            `${(from * minutes).toFixed(1)} min ${step.goal} ${String(step.resource ?? step.target ?? "")}: ${results.join(" | ") || "never ended"}`,
        ),
      ]),
    );
    const summary = {
      kind,
      minutes,
      exits,
      stopMs: stops,
      leaks,
      refused,
      rejections,
      playersLeftOnline: online?.[1],
      steps,
      books,
    };
    writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
    console.log(`${report}\nOutput: ${out}`);
    const clean = exits.every((code) => code === 0) && !rejections.length;
    return clean && !leaks.length && !refused.length ? 0 : 1;
  } catch (error) {
    log("fatal", String(error instanceof Error ? error.stack : error));
    console.log(`The rehearsal could not finish: ${String(error)}`);
    return 2;
  } finally {
    // An error may have left the citizens connected.
    if (manager?.["running"]) await manager.stop().catch(() => undefined);
    const killed = await server.stop();
    log("server_stopped", { gone: server.gone, killed });
    globalThis.fetch = realFetch;
    closeLog();
  }
}

async function main(mode: string | undefined): Promise<number> {
  const dir = process.env.DEMO_REHEARSAL_DIR;
  if (!dir) throw new Error("Start it with scripts/smoke/run-demo-rehearsal.sh");
  if (mode === "cleanup") {
    if (killOwnServer(dir))
      console.log("The rehearsal's server was still running and was stopped.");
    return 0;
  }
  if (mode !== "solo" && mode !== "duel" && mode !== "local")
    throw new Error("Say solo, duel or local");
  return runServerRehearsal({
    dir,
    out: process.env.DEMO_REHEARSAL_OUT!,
    port: Number(process.env.DEMO_REHEARSAL_PORT ?? 25637),
    dashboardPort: Number(process.env.DEMO_REHEARSAL_DASHBOARD ?? 3987),
    kind: mode,
    model: process.env.DEMO_REHEARSAL_MODEL,
    minutes: Number(process.env.DEMO_REHEARSAL_MINUTES ?? 12),
    cooldownSeconds: Number(process.env.DEMO_REHEARSAL_COOLDOWN ?? (mode === "local" ? 60 : 10)),
  });
}

if (process.argv[1]?.endsWith("server-rehearsal.ts"))
  main(process.argv[2]).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
