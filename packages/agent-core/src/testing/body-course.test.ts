import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { courseReport, runCourse, type CourseHost, type Station } from "./body-course.js";
import { killOwnServer } from "./body-course-run.js";
import { smokeSevenPond } from "@civ/minecraft-adapter/testing";
import { pickStations, STATIONS, watchCrossing } from "./body-course-stations.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function pretendHost(over: Partial<CourseHost> = {}) {
  const calls: string[] = [];
  let tell: ((trouble: { died: boolean; what: string }) => void) | undefined;
  const signals: AbortSignal[] = [];
  const host: CourseHost = {
    prepare: async (station) => void calls.push(`prepare ${station.name}`),
    place: async () => undefined,
    renew: async () => void calls.push("renew"),
    tools: (_station, _index, signal) => {
      signals.push(signal);
      const position = { x: 1, y: 2, z: 3 };
      const see = () => ({
        position,
        health: 7,
        food: 20,
        air: 3,
        sprinting: false,
        timeOfDay: 0,
      });
      return { see } as never;
    },
    onTrouble: (listener) => {
      tell = listener;
      return () => (tell = undefined);
    },
    evidence: () => ["position 1,2,3", "terrain rock"],
    takeLines: () => [],
    broken: () => undefined,
    log: () => undefined,
    ...over,
  };
  return { host, calls, signals, tell: (died: boolean, what: string) => tell?.({ died, what }) };
}
const station = (name: string, run: Station["run"], more: Partial<Station> = {}): Station => ({
  name,
  what: name,
  limitMs: 200,
  run,
  ...more,
});
const options = () => ({ deadline: Date.now() + 60_000, settleMs: 50, sampleMs: 10 });
const short = (results: Array<{ station: string; status: string; reason: string }>) =>
  results.map((r) => `${r.station} ${r.status}: ${r.reason}`);
const fine = async () => "fine";

it("shows how the body moved even when there are many terrain lines", async () => {
  const lines = [...Array(9).fill("[diag terrain] rock"), "[diag move] put back #1"];
  let asked = 0;
  const { host } = pretendHost({ takeLines: () => ((asked += 1) > 1 ? lines : []) });
  const fails = station("wall", () => Promise.reject(new Error("stuck")));
  const [result] = await runCourse(host, [fails], { deadline: Date.now() + 5_000 });
  expect(result!.evidence).toContain("[diag move] put back #1");
  expect(result!.evidence).toContain("(5 more lines in the log)");
});

it("builds the pond in which Atlas drowned, no easier and no harder", async () => {
  const pond = STATIONS.find(({ name }) => name === "pond")!;
  const cells = new Map<string, string>();
  await pond.build!({
    fill: async (from: number[], to: number[], block: string) => {
      for (let x = from[0]!; x <= to[0]!; x += 1)
        for (let y = from[1]!; y <= to[1]!; y += 1)
          for (let z = from[2]!; z <= to[2]!; z += 1) cells.set(`${x},${y},${z}`, block);
    },
  } as never);
  // The body starts where Atlas drowned, at -8,61,3.
  expect(pond.start).toEqual([0, -3, 0]);
  const kind = (name: string) =>
    ["air", "leaf_litter"].includes(name) ? "air" : name === "water" ? "water" : "solid";
  for (let x = -20; x <= 28; x += 1)
    for (let y = -14; y <= 8; y += 1)
      for (let z = -20; z <= 20; z += 1) {
        const built = cells.get(`${x},${y},${z}`) ?? (y < 0 ? "stone" : "air");
        const there = kind(smokeSevenPond(x - 8, y + 64, z + 3));
        if (kind(built) !== there) expect.fail(`${x},${y},${z}: ${built}, but it was ${there}`);
      }
});

describe("the body course runner", () => {
  it("gives every station its own result, whatever the ones before did", async () => {
    const { host, calls, signals, tell } = pretendHost();
    const results = await runCourse(
      host,
      [
        station("throws", async () => {
          throw new Error("no way through");
        }),
        station("hangs", () => new Promise<string>(() => undefined)),
        station("dies", async () => {
          tell(true, "died: drowned");
          return new Promise<string>(() => undefined);
        }),
        station("works", fine),
      ],
      options(),
    );
    expect(short(results)).toEqual([
      "throws failed: no way through",
      "hangs failed: still not done after 0 s",
      "dies failed: died: drowned",
      "works passed: fine",
    ]);
    // An action that will not stop must not go on under the next station.
    expect(calls).toEqual([
      "prepare throws",
      "prepare hangs",
      "renew",
      "prepare dies",
      "renew",
      "prepare works",
    ]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(results[1]!.evidence).toEqual([
      "lowest air 3, lowest health 7.0",
      "0s at 1.0,2.0,3.0 air 3 health 7.0",
      "position 1,2,3",
      "terrain rock",
      "the action did not stop when told to; the body was replaced",
    ]);
    expect(results[3]!.evidence).toEqual([]);
  });

  it("allows the one death a station asks for, and no second", async () => {
    const { host, tell } = pretendHost();
    const dying = (times: number) => async () => {
      for (let i = 0; i < times; i++) tell(true, "died: kill");
      await sleep(5);
      return "back";
    };
    const results = await runCourse(
      host,
      [
        station("once", dying(1), { diesOnce: true }),
        station("twice", dying(2), { diesOnce: true }),
        station("unasked", dying(1)),
      ],
      options(),
    );
    expect(results.map((r) => r.status)).toEqual(["passed", "failed", "failed"]);
  });

  it("calls a station not reached when it could not start clean, and tries the next", async () => {
    const { host } = pretendHost({
      prepare: async ({ name }) => {
        if (name === "one") throw new Error("health 3");
      },
    });
    const results = await runCourse(host, [station("one", fine), station("two", fine)], options());
    expect(short(results)).toEqual([
      "one not reached: could not start clean: health 3",
      "two passed: fine",
    ]);
  });

  it("starts nothing after the deadline or without a server", async () => {
    const late = pretendHost();
    const stations = [station("one", () => sleep(80).then(fine)), station("two", fine)];
    const out = await runCourse(late.host, stations, { ...options(), deadline: Date.now() + 40 });
    expect(out.map((r) => r.status)).toEqual(["failed", "not reached"]);
    expect(out[1]!.reason).toBe("the course ran out of time");

    let gone: string | undefined;
    const { host } = pretendHost({ broken: () => gone });
    const crash = station("one", async () => {
      gone = "the server stopped";
      throw new Error("no answer");
    });
    expect(short(await runCourse(host, [crash, station("two", fine)], options()))).toEqual([
      "one failed: the server stopped",
      "two not reached: the server stopped",
    ]);
  });
});

describe("the stations", () => {
  it("fit into the time of the course, with their preparation", () => {
    const whole = pickStations([]);
    const limits = whole.reduce((sum, s) => sum + s.limitMs, 0);
    expect(limits + whole.length * 6_000).toBeLessThan(17 * 60_000);
    expect(new Set(STATIONS.map((s) => s.name)).size).toBe(STATIONS.length);
  });

  it("can be picked by name, and a wrong name is refused", () => {
    expect(pickStations(["pond", "walk"]).map((s) => s.name)).toEqual(["walk", "pond"]);
    // Only this one has to be named: every other station is part of the whole course.
    expect(STATIONS.filter((s) => !pickStations([]).includes(s)).map((s) => s.name)).toEqual([
      "stone",
    ]);
    expect(pickStations(["stone", "wood"]).map((s) => s.name)).toEqual(["wood", "stone"]);
    expect(() => pickStations(["pnd"])).toThrow(/No station is called pnd\. Stations: walk,/);
  });
});

describe("crossing the ditch", () => {
  const how = (...path: Array<[number, number]>) => {
    const crossing = watchCrossing({ x: 5, y: 64, z: 0 });
    for (const [x, y] of path) crossing.look({ x, y: 64 + y, z: 0.5 });
    return crossing.how();
  };

  it("counts a jump over it and a step through it", () => {
    expect(how([4.7, 0.4], [5.1, 1], [5.6, 1.1], [6.1, 0.8])).toBe("jumped over it");
    expect(how([4.7, 0], [5.5, -0.5], [5.7, -1], [5.7, -0.3], [5.9, 0.25], [6.1, 0])).toBe(
      "stepped through it",
    );
    // Turned back once, then across.
    expect(how([4.9, 0], [5.2, 0], [4.8, 0], [5.3, 0.5], [6, 0.6])).toBe("jumped over it");
  });

  it("does not count a level walk, a body that was put there, a fall, or one that stays in it", () => {
    expect(how([4.7, 0], [5.1, 0], [5.6, 0], [6.1, 0])).toBeUndefined();
    expect(how([0.5, 0], [12, 0])).toBeUndefined();
    expect(how([4.7, 0], [5.1, 0], [12, 0.5])).toBeUndefined();
    expect(how([0.5, 0], [5.5, 3], [5.5, 2.2], [5.5, -1], [5.8, 0.2], [6.1, 0])).toBeUndefined();
    expect(how([4.7, 0], [5.5, -0.5], [5.5, -1], [5.5, -1])).toBeUndefined();
  });
});

describe("the page to post", () => {
  it("shows the time of each station against its limit, and which ones were close", () => {
    const stations = ["quick", "near", "late", "never"].map((name) =>
      station(name, fine, { limitMs: 25_000 }),
    );
    const result = (name: string, status: "passed" | "failed" | "not reached", ms: number) => ({
      station: name,
      status,
      ms,
      reason: "why",
      evidence: [],
    });
    const page = courseReport(
      stations,
      [
        result("quick", "passed", 3_400),
        result("near", "passed", 20_100),
        result("late", "failed", 25_000),
        result("never", "not reached", 45_000),
      ],
      { commit: "abc", minutes: 1, finished: true },
    );
    expect(page).toContain("| passed | 3.4 of 25 s | why |");
    expect(page).toContain("| passed | 20.1 of 25 s, **close** | why |");
    expect(page).toContain("| **failed** | 25.0 of 25 s | why |");
    expect(page).toContain("| **not reached** | - | why |");
  });

  it("lists every station, also those that never ran, and fits in one comment", () => {
    const stations = [station("one", fine), station("two", fine), station("three", fine)];
    const evidence = Array.from({ length: 60 }, () => "x".repeat(2_000));
    const failed = { status: "failed" as const, ms: 1_234, reason: "a | b\nc", evidence };
    const page = courseReport(
      stations,
      [
        { station: "one", ...failed, evidence: ["position 1,2,3"] },
        { station: "two", ...failed },
      ],
      { commit: "abc", minutes: 1, finished: false },
    );
    expect(page).toContain("0 passed, 2 failed, 1 not reached. Commit abc, 1.0 minutes.");
    expect(page).toContain("| 1 | one | one | **failed** | 1.2 of 0.2 s | a / b c |");
    expect(page).toContain(
      "| 3 | three | three | **not reached** | - | the course is still running |",
    );
    expect(page).toContain("**one**: a / b c\n\n```text\nposition 1,2,3\n```");
    expect(page).toContain("Details of 1 more failures did not fit");
    expect(page.length).toBeLessThan(65_536);
  });
});

/** The script itself, with a Node program in place of Java. The body cannot join it, so no station runs. */
describe("run-body-course.sh", () => {
  const script = fileURLToPath(
    new URL("../../../../scripts/smoke/run-body-course.sh", import.meta.url),
  );
  // Plain `bash` on Windows can be the one of WSL.
  const bash =
    process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/usr/bin/env";
  const via = process.platform === "win32" ? [] : ["bash"];
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function setup(server: string) {
    const dir = mkdtempSync(join(tmpdir(), "civ course script "));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    const jar = join(dir, "paper jar.jar");
    writeFileSync(jar, "not a real jar");
    const program = join(dir, "server.mjs");
    const started = join(dir, "started.json");
    writeFileSync(
      program,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const settings = readFileSync("server.properties", "utf8");
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const updates = read("config/paper-global.yml");
const statistics = read("plugins/bStats/config.yml");
writeFileSync(${JSON.stringify(started)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), settings, updates, statistics, jar: existsSync("paper.jar") }));
console.log("Done (1.0s)!");
setInterval(() => undefined, 1000);
${server}
`,
    );
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const result = join(dir, "result.md");
    const env = {
      ...process.env,
      BODY_COURSE_PRETEND_SERVER: program,
      BODY_COURSE_PORT: String(port),
      BODY_COURSE_RESULT: result,
    };
    const seen = () =>
      JSON.parse(readFileSync(started, "utf8")) as {
        pid: number;
        cwd: string;
        settings: string;
        updates: string;
        statistics: string;
        jar: boolean;
      };
    return { args: [...via, script, jar, "walk", "pond"], env, result, started, seen, port };
  }
  const running = (pid: number) => {
    try {
      // A stopped program can stay listed until someone asks how it ended.
      if (process.platform === "linux" && / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")))
        return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("starts one server on 127.0.0.1, stops it, deletes the world and leaves the result", async () => {
    const { args, env, result, seen, port } = await setup(
      `process.stdin.on("data", (text) => { if (String(text).trim() === "stop") process.exit(0); });`,
    );
    const { status, stdout, stderr } = spawnSync(bash, args, { env, encoding: "utf8" });
    expect(stderr).toBe("");
    expect(status).toBe(2);
    expect(stdout).toContain("Server stopped, world deleted.");
    expect(stdout).toContain("Result to post: ");
    const page = readFileSync(result, "utf8");
    expect(page).toContain("0 passed, 0 failed, 2 not reached");
    expect(page).toContain("The course could not run: the body could not join");
    const { pid, cwd, settings, updates, statistics, jar } = seen();
    expect(jar).toBe(true);
    expect(settings).toContain(`server-ip=127.0.0.1\nserver-port=${port}\n`);
    // Paper looks for updates and sends statistics unless told not to.
    expect(updates).toBe("_version: 31\nupdate-checker:\n  enabled: false\n");
    expect(statistics).toBe("enabled: false\n");
    const smoke = readFileSync(join(script, "..", "run-smoke.sh"), "utf8");
    expect(smoke).toContain('keep_server_local "$WORK/server"');
    expect(running(pid)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  }, 120_000);

  it("stops the server also when the course itself is killed", async () => {
    // It ignores "stop", as a server that hangs, and says who started it.
    const { args, env, started, seen } = await setup(
      `writeFileSync(${JSON.stringify("parent.txt")}, String(process.ppid));`,
    );
    const child = spawn(bash, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    child.stdout.on("data", (data) => (said += data));
    child.stderr.on("data", (data) => (said += data));
    const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
    for (let i = 0; i < 600 && !existsSync(started); i++) await sleep(100);
    await sleep(500);
    const { pid, cwd } = seen();
    process.kill(Number(readFileSync(join(cwd, "parent.txt"), "utf8")), "SIGKILL");
    expect(await ended).not.toBe(0);
    // On Windows a program that Node started ends with it.
    if (process.platform !== "win32") expect(said).toContain("still running and was stopped");
    expect(said).toContain("Server stopped, world deleted.");
    expect(running(pid)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  }, 120_000);

  it("finds a server that was left running by its own word, and leaves another one alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-course-token-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const program = join(dir, "idle.mjs");
    writeFileSync(program, "setInterval(() => undefined, 1000);");
    const start = (word: string) => {
      const child = spawn(process.execPath, [program, `-Dciv.course=${word}`], { stdio: "ignore" });
      cleanups.push(() => child.kill("SIGKILL"));
      return child;
    };
    const mine = `civ-body-course-${randomUUID()}`;
    const [own, other] = [start(mine), start(`civ-body-course-${randomUUID()}`)];
    const ended = new Promise((resolve) => own.once("exit", resolve));
    await sleep(500);
    expect(killOwnServer(dir)).toBe(0);
    writeFileSync(join(dir, "server-token.txt"), mine);
    expect(killOwnServer(dir)).toBe(1);
    await ended;
    await sleep(200);
    expect(other.exitCode ?? other.signalCode).toBeNull();
  }, 90_000);

  it("starts nothing for a station that does not exist", async () => {
    const { args, env, started, result } = await setup("");
    const { status, stderr } = spawnSync(bash, [...args, "pnd"], { env, encoding: "utf8" });
    expect(status).toBe(2);
    expect(stderr).toContain("No station is called pnd");
    expect(existsSync(started)).toBe(false);
    expect(existsSync(result)).toBe(false);
    expect(readdirSync(join(result, ".."))).not.toContain("result.log");
  }, 60_000);
});
