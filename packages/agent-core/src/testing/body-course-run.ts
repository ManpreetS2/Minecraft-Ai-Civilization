/**
 * Runs the body test course on a throwaway Paper server. Started by scripts/smoke/run-body-course.sh, which makes the
 * folder and deletes it afterwards. Starts one server on 127.0.0.1 and stops that one only. No model and no paid request.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describeTerrainColumn, MinecraftBody, resetNavDiagnostics } from "@civ/minecraft-adapter";
import { EventBus, loadConfig, type Vec3 } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { bodyContext, executePlan } from "../executor.js";
import { SettlementRuntime } from "../settlement-runtime.js";
import { INTERRUPTED_BY_THREAT, watchThreats } from "../threat-watch.js";
import { pickStations, STATIONS } from "./body-course-stations.js";
import {
  courseReport,
  runCourse,
  type Attempt,
  type CourseHost,
  type StationResult,
  type StationTools,
} from "./body-course.js";
import { openSmokeStore, planSmokeChoice, smokeCitizenId } from "./smoke-citizens.js";

const NAME = "BodyTest";
const CITIZEN = smokeCitizenId(NAME);
const GROUND_Y = 64;
const SPACING = 128;
/** Counted from the start of the program. With the stop below, the whole run stays under 20 minutes. */
const COURSE_MS = 17.5 * 60_000;
const START_MS = 180_000;
const STOP_MS = 45_000;
const REFUSED =
  /Unknown or incomplete command|Incorrect argument|Expected (whitespace|float|double|integer|boolean)|<--\[HERE\]|No (player|entity) was found|Unknown (item|block)/i;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line no-control-regex -- colour codes of the server console
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
const tokenFile = (dir: string) => join(dir, "server-token.txt");

/**
 * Stop what is left of the server this folder started. It is found by the random word on its command line, never by its
 * name or port, so another server is never touched. Returns how many processes were stopped.
 */
export function killOwnServer(dir: string): number {
  if (!existsSync(tokenFile(dir))) return 0;
  const token = readFileSync(tokenFile(dir), "utf8").trim();
  if (!/^civ-body-course-[0-9a-f-]{36}$/.test(token)) return 0;
  // The word goes through the environment, or the search would find itself.
  const listed =
    process.platform === "win32"
      ? spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:COURSE_TOKEN) } | ForEach-Object { $_.ProcessId }",
          ],
          { env: { ...process.env, COURSE_TOKEN: token }, encoding: "utf8", timeout: 60_000 },
        ).stdout
      : (spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).stdout ?? "")
          .split("\n")
          .filter((line) => line.includes(token))
          .map((line) => line.trim().split(/\s+/)[0])
          .join("\n");
  let killed = 0;
  for (const word of (listed ?? "").split(/\s+/)) {
    const pid = Number(word);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
      killed += 1;
    } catch {
      // It ended by itself in the meantime.
    }
  }
  return killed;
}

type Wire = {
  on(name: string, listener: (packet: never) => void): void;
  removeListener(name: string, listener: (packet: never) => void): void;
};

/** Hears the block-break effect as it comes from the server, whatever the dig makes of it. */
export function listenForBreakEffect(bot: object, tell: (cell: Vec3) => void): () => void {
  const wire = (bot as { _client: Wire })._client;
  const hear = ({ effectId, location }: { effectId: number; location: Vec3 }) => {
    if (effectId === 2001) tell({ x: location.x, y: location.y, z: location.z });
  };
  wire.on("world_event", hear);
  return () => wire.removeListener("world_event", hear);
}

/** Another server on the port would answer the body in place of ours. */
async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

export type RunOptions = {
  /** Holds `server/` with paper.jar and its settings. */
  dir: string;
  port: number;
  /** Where the page to post is written; the log goes next to it. */
  result: string;
  commit: string;
  stations: readonly string[];
};

/** 0: all passed. 1: at least one did not. 2: the course could not run. */
export async function runBodyCourse(options: RunOptions): Promise<number> {
  const t0 = Date.now();
  const stations = pickStations(options.stations);
  const logFile = options.result.replace(/\.md$/, "") + ".log";
  mkdirSync(dirname(options.result), { recursive: true });
  /** The page is made to be posted, so it names no folder of this computer. */
  const clean = (text: string) =>
    [options.dir, homedir()]
      .flatMap((path) => [path, path.replaceAll("\\", "/"), path.replaceAll("/", "\\")])
      .reduce((all, path) => all.replaceAll(path, "~"), text);
  const log = (kind: string, data: unknown) =>
    appendFileSync(logFile, `${JSON.stringify({ t: (Date.now() - t0) / 1000, kind, data })}\n`);
  let results: StationResult[] = [];
  const write = (finished: boolean, note?: string) => {
    const minutes = (Date.now() - t0) / 60_000;
    const page = clean(
      courseReport(stations, results, { commit: options.commit, minutes, finished, note }),
    );
    writeFileSync(options.result, page);
    return page;
  };
  write(false);

  const lines: string[] = [];
  const print = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("[diag ")) {
      lines.push(args[0]);
      log("diag", args[0]);
    } else log("print", args.map(String).join(" "));
  };

  let java: ChildProcess | undefined;
  let gone: string | undefined;
  let console_ = "";
  let body: MinecraftBody | undefined;
  const alive = () => Boolean(java && java.exitCode === null && java.signalCode === null && !gone);

  let stopping: Promise<void> | undefined;
  const stopServer = () =>
    (stopping ??= (async () => {
      if (alive()) {
        java!.stdin?.write("stop\n");
        for (const end = Date.now() + STOP_MS; alive() && Date.now() < end;) await sleep(100);
      }
      // The word is looked for even when the server ended: some Java installs start a second process.
      const killed = killOwnServer(options.dir);
      log("server_stopped", { exitCode: java?.exitCode, killed });
    })());
  // Ctrl+C, a closed window and the time limit of the script all stop the server first.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;
  const onSignal = (signal: string) => {
    write(true, `Stopped early (${signal}).`);
    void stopServer().finally(() => process.exit(2));
  };
  for (const signal of signals) process.on(signal, onSignal);

  try {
    if (!(await portIsFree(options.port)))
      throw new Error(`port ${options.port} is in use by another program; nothing was started`);
    const token = `civ-body-course-${randomUUID()}`;
    writeFileSync(tokenFile(options.dir), token);
    const javaArgs = [`-Dciv.course=${token}`, "-Xms1G", "-Xmx2G", "-jar", "paper.jar", "--nogui"];
    // For the offline test of the script: a Node program that stands in for the server.
    const pretend = process.env.BODY_COURSE_PRETEND_SERVER;
    java = spawn(pretend ? process.execPath : "java", pretend ? [pretend, ...javaArgs] : javaArgs, {
      cwd: join(options.dir, "server"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    java.once("error", (error) => (gone = `the server did not start: ${error.message}`));
    java.once("exit", (code) => (gone ??= `the server stopped (exit code ${code})`));
    java.stdin?.on("error", () => undefined);
    let ready = false;
    const hear = (data: Buffer) => {
      const text = plain(data.toString());
      console_ += text;
      if (console_.length > 200_000) console_ = console_.slice(-100_000);
      if (/Done \(/.test(console_)) ready = true;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        log("server", line.trim().slice(0, 500));
        if (/moved wrongly|moved too quickly|lost connection|Kicked/i.test(line))
          lines.push(`[server] ${line.trim().slice(0, 200)}`);
      }
    };
    java.stdout?.on("data", hear);
    java.stderr?.on("data", hear);
    for (const end = Date.now() + START_MS; !ready && !gone && Date.now() < end;) await sleep(100);
    if (gone) throw new Error(gone);
    if (!ready) throw new Error("the server was not ready within 3 minutes");

    // One question at a time: an answer does not say which command it belongs to.
    let queue: Promise<unknown> = Promise.resolve();
    const command = (line: string, confirmed: RegExp, ms = 5_000) => {
      const ask = async (): Promise<RegExpMatchArray | null> => {
        if (!alive()) return null;
        console_ = "";
        java!.stdin!.write(`${line}\n`);
        let match: RegExpMatchArray | null = null;
        for (const end = Date.now() + ms; !match && Date.now() < end;) {
          await sleep(25);
          match = console_.match(confirmed);
          if (!match && (REFUSED.test(console_) || !alive())) break;
        }
        log("command", { line, confirmed: Boolean(match) });
        return match;
      };
      const answer = queue.then(ask, ask);
      queue = answer;
      return answer;
    };
    const must = async (line: string, confirmed: RegExp) => {
      const match = await command(line, confirmed);
      if (!match) throw new Error(`the server did not confirm: ${line}`);
      return match;
    };

    // What the solo demo sets; the environment cannot change it here either.
    const config = loadConfig({
      ...process.env,
      MINECRAFT_HOST: "127.0.0.1",
      MINECRAFT_PORT: String(options.port),
      MINECRAFT_AUTH_MODE: "offline",
      DATABASE_PATH: join(options.dir, "course.sqlite"),
      LLM_ENABLED: "false",
      OLLAMA_ENABLED: "false",
      COMMUNITIES_JSON: undefined,
      SIM_PERMADEATH_ENABLED: "false",
      SIM_PRIVATE_OWNERSHIP: "true",
    });
    const events = new EventBus(2_000);
    const store = openSmokeStore(config.DATABASE_PATH, [NAME]);
    const runtime = new SettlementRuntime();
    let respawns = 0;
    let died = false;
    let tellTrouble: ((trouble: { died: boolean; what: string }) => void) | undefined;
    events.on((event) => {
      if (/Perception|Heartbeat|Observed/.test(event.type)) return;
      const payload = (event as { payload?: Record<string, unknown> }).payload;
      log("event", { type: event.type, payload });
      if (event.type === "CitizenRespawned") respawns += 1;
      if (event.type === "CitizenBodyDied") died = true;
      if (event.type === "CitizenBodyDied")
        tellTrouble?.({ died: true, what: `died: ${String(payload?.cause ?? "unknown cause")}` });
      if (event.type === "CitizenKicked" || event.type === "CitizenDisconnected")
        tellTrouble?.({
          died: false,
          what: `lost its connection: ${String(payload?.reason ?? "no reason")}`,
        });
    });

    const renew = async () => {
      await body?.disconnect("course-renew");
      body = undefined;
      let error = "";
      for (let i = 0; i < 3 && alive(); i++) {
        // The server needs a moment to forget the last one.
        await sleep(i ? 3_000 : 500);
        const next = new MinecraftBody({
          username: NAME,
          config,
          reconnect: false,
          allowRespawn: true,
          events,
          citizenId: CITIZEN,
          lockDir: join(options.dir, "locks"),
        });
        const joined = await next.connect();
        if (joined.success) {
          body = next;
          return;
        }
        error = joined.error;
        await next.disconnect("course-renew");
      }
      throw new Error(`the body could not join: ${error || gone}`);
    };
    const bot = () => {
      const live = body?.getBot();
      if (!live?.entity) throw new Error("no body");
      return live;
    };
    const origin = (index: number): Vec3 => ({ x: index * SPACING, y: GROUND_Y, z: 0 });
    const held = () => body?.observe().inventory ?? [];
    const until = async (ms: number, done: () => boolean) => {
      for (const end = Date.now() + ms; ; await sleep(50)) {
        try {
          if (done()) return true;
        } catch {
          // Between two bodies.
        }
        if (Date.now() >= end) return false;
      }
    };
    const see = () => {
      const live = bot();
      return {
        position: body?.position(),
        health: live.health ?? 0,
        food: live.food ?? 0,
        air: live.oxygenLevel ?? 20,
        sprinting: live.getControlState?.("sprint") ?? false,
        timeOfDay: live.time?.timeOfDay ?? 0,
      };
    };
    const box = (index: number, from: readonly number[], to: readonly number[]) => {
      const o = origin(index);
      const cell = ([x, y, z]: readonly number[]) => `${o.x + x!} ${o.y + y!} ${o.z + z!}`;
      return `${cell(from)} ${cell(to)}`;
    };
    const fill = async (index: number, from: number[], to: number[], block: string) => {
      const line = `fill ${box(index, from, to)} minecraft:${block}`;
      // Ground that was only just asked for takes a moment to load.
      for (let i = 0; i < 20; i++) {
        const said = await command(line, /Successfully filled|No blocks were filled|(not loaded)/i);
        if (said && !said[1]) return;
        if (!said) break;
        await sleep(500);
      }
      throw new Error(`the server did not confirm: ${line}`);
    };
    const teleport = async (index: number, [x, y, z]: readonly [number, number, number]) => {
      const o = origin(index);
      const to = { x: o.x + x + 0.5, y: o.y + y, z: o.z + z + 0.5 };
      await must(`tp ${NAME} ${to.x} ${to.y} ${to.z} -90 0`, /Teleported/i);
      const there = await until(10_000, () => {
        const p = body!.position()!;
        const under = bot().blockAt(bot().entity.position.offset(0, -1, 0));
        return Math.hypot(p.x - to.x, p.z - to.z) < 1 && Math.abs(p.y - to.y) < 2 && Boolean(under);
      });
      if (!there) throw new Error("the body did not arrive where it was put");
    };
    /** A corner no station builds on. */
    const WAITING = [-16, 0, -16] as const;

    /** The station being prepared. An older preparation that ran out of time must not go on under the next one. */
    let turn = -1;
    const host: CourseHost = {
      log,
      broken: () => gone,
      renew,
      takeLines: () => lines.splice(0),
      onTrouble(tell) {
        tellTrouble = tell;
        return () => (tellTrouble = undefined);
      },
      async prepare(_station, index) {
        turn = index;
        const step = async (line: string, confirmed: RegExp) => {
          if (turn !== index) throw new Error("another station has started");
          await command(line, confirmed);
        };
        if (!body?.getBot()?.entity) await renew();
        // One that has just died is on its way back.
        if (!(await until(15_000, () => bot().health > 0 && !body!.isAwaitingRespawn())))
          await renew();
        // Mineflayer keeps the air of the old life: the server does not send it again while it is full.
        if (died) await renew();
        died = false;
        const ok = /difficulty|Set the|Removed|No items|no effects|Killed|No entity|Marked|marked/i;
        await step("difficulty easy", ok);
        await step("time set day", ok);
        await step("weather clear", ok);
        const o = origin(index);
        await step(`forceload add ${o.x - 20} -20 ${o.x + 28} 20`, ok);
        await fill(index, [-20, -14, -20], [28, -2, 20], "stone");
        await fill(index, [-20, -1, -20], [28, -1, 20], "grass_block");
        await fill(index, [-20, 0, -20], [28, 8, 20], "air");
        await step("kill @e[type=!minecraft:player]", ok);
        const live = bot();
        body!.stopPathfinding();
        if (live.currentWindow) live.closeWindow(live.currentWindow);
        await step(`effect clear ${NAME}`, ok);
        await teleport(index, WAITING);
        await step(`clear ${NAME}`, ok);
        const applied = /Applied effect|Unable to apply/i;
        await step(`effect give ${NAME} minecraft:instant_health 1 5`, applied);
        await step(`effect give ${NAME} minecraft:saturation 1 20`, applied);
        const whole = () => {
          const { health, food, air } = see();
          return health >= 20 && food >= 20 && air >= 20 && !held().length && bot().entity.onGround;
        };
        if (!(await until(12_000, whole))) {
          const { health, food, air } = see();
          throw new Error(
            `health ${health}, food ${food}, air ${air}, ${held().length} kinds of item held`,
          );
        }
      },
      place: (station, index) => teleport(index, station.start ?? [0, 0, 0]),
      evidence() {
        const live = bot();
        const p = live.entity.position;
        const { health, food, air } = see();
        return [
          `position ${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)} air ${air} health ${health} food ${food}`,
          `terrain ${describeTerrainColumn(live, p)}`,
        ];
      },
      tools(_station, index, signal): StationTools {
        const o = origin(index);
        const guard = () => {
          if (signal.aborted) throw new Error("this station is over");
        };
        // The wiring of AgentManager: its own AbortController per action, and watchThreats on all but flee and attack.
        const act = async (
          label: string,
          action: (ctx: SkillContext) => Promise<Attempt>,
          watched = true,
        ): Promise<Attempt> => {
          guard();
          const abort = new AbortController();
          const end = () => abort.abort();
          signal.addEventListener("abort", end, { once: true });
          const ctx = body && bodyContext(body, abort.signal, events, CITIZEN);
          if (!ctx) return { success: false, code: "NOT_CONNECTED" };
          resetNavDiagnostics();
          const watch = watched ? watchThreats(body!, abort) : undefined;
          const started = Date.now();
          try {
            const raw = await action(ctx);
            const result =
              watch?.tripped && !raw.success ? { ...raw, code: INTERRUPTED_BY_THREAT } : raw;
            log("action", { label, ms: Date.now() - started, ...result });
            return result;
          } finally {
            watch?.stop();
            signal.removeEventListener("abort", end);
          }
        };
        const plan = (goal: string, item?: string) =>
          planSmokeChoice(store, CITIZEN, body!.observe(), goal, item);
        const carryOut = (p: ReturnType<typeof plan>) =>
          act(
            `${p.source} ${p.action}`,
            (ctx) => executePlan(ctx, p, store, events, runtime),
            p.action !== "flee" && p.action !== "attack",
          );
        const reflexes = async (goal: string, item?: string) => {
          for (let i = 0; i < 5 && !signal.aborted; i++) {
            const p = plan(goal, item);
            if (p.source === "llm") return p;
            await carryOut(p);
          }
          return undefined;
        };
        return {
          name: NAME,
          at: (dx, dy, dz) => ({ x: o.x + dx, y: o.y + dy, z: o.z + dz }),
          async fill(from, to, block) {
            guard();
            await fill(index, from, to, block);
          },
          async command(line, confirmed) {
            guard();
            return command(line, confirmed);
          },
          async must(line, confirmed) {
            guard();
            return must(line, confirmed);
          },
          async give(item, count) {
            guard();
            await must(`give ${NAME} minecraft:${item} ${count}`, /Gave \d+/i);
            const has = () => held().some((i) => i.name === item && i.count >= count);
            if (!(await until(5_000, () => signal.aborted || has())))
              throw new Error(`never got the ${item} it was given`);
          },
          act: (label, action) => act(label, action),
          async choose(goal, item) {
            const p = await reflexes(goal, item);
            if (p) return carryOut(p);
            return {
              success: false,
              code: INTERRUPTED_BY_THREAT,
              error: "safety reflexes kept coming first",
            };
          },
          async reflexes() {
            await reflexes("explore");
          },
          async serverPosition() {
            guard();
            const [, x, y, z] = await must(
              `data get entity ${NAME} Pos`,
              /entity data: \[(-?[\d.E-]+)d, (-?[\d.E-]+)d, (-?[\d.E-]+)d/,
            );
            return { x: Number(x), y: Number(y), z: Number(z) };
          },
          async serverCount(item) {
            guard();
            // A count of 0 removes nothing and only counts.
            const [, n] = await must(
              `clear ${NAME} minecraft:${item} 0`,
              /Found (\d+) matching|No items were found/i,
            );
            return Number(n ?? 0);
          },
          async serverBlockIs(p, block) {
            guard();
            const [said] = await must(
              `execute if block ${p.x} ${p.y} ${p.z} minecraft:${block}`,
              /Test (passed|failed)/i,
            );
            return /passed/i.test(said);
          },
          see,
          eachTick(look) {
            const live = bot();
            const tick = () => {
              // An error in here would end up in Mineflayer's own movement.
              if (body?.getBot()?.entity) look(see());
            };
            live.on("physicsTick", tick);
            return () => void live.removeListener("physicsTick", tick);
          },
          onBreakEffect: (tell) => listenForBreakEffect(bot(), tell),
          wait: sleep,
          until: async (ms, done) =>
            (await until(ms, () => signal.aborted || done())) && !signal.aborted,
          respawns: () => respawns,
          over: () => signal.aborted,
        };
      },
    };

    await renew();
    await runCourse(host, stations, {
      deadline: t0 + COURSE_MS,
      onResult(all) {
        results = all;
        write(false);
        const r = all.at(-1)!;
        print(`${r.status.padEnd(11)} ${r.station} (${(r.ms / 1000).toFixed(1)} s) ${r.reason}`);
      },
    });
    await body?.disconnect("course-end");
    store.close();
    await stopServer();
    print(`\n${write(true)}`);
    return results.every((r) => r.status === "passed") ? 0 : 1;
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    log("fatal", error instanceof Error ? error.stack : said);
    await body?.disconnect("course-end").catch(() => undefined);
    await stopServer();
    print(`\n${write(true, `The course could not run: ${said}`)}`);
    return 2;
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    console.log = print;
  }
}

async function main(args: string[]): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === "check") {
    for (const s of rest.length ? pickStations(rest) : STATIONS)
      console.log(`${s.name.padEnd(13)} ${s.what}${s.onlyByName ? " (only when named)" : ""}`);
    return 0;
  }
  const dir = process.env.COURSE_DIR;
  if (!dir) throw new Error("Start it with scripts/smoke/run-body-course.sh");
  if (mode === "cleanup") {
    const killed = killOwnServer(dir);
    if (killed) console.log("The course's server was still running and was stopped.");
    return 0;
  }
  return runBodyCourse({
    dir,
    port: Number(process.env.COURSE_PORT),
    result: process.env.COURSE_RESULT!,
    commit: process.env.COURSE_COMMIT ?? "unknown",
    stations: rest,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
