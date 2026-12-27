/**
 * scripts/solo-run.sh from start to end, typed into a real terminal (Python's pty, on Windows one of Git Bash), with a small
 * stand-in for Java and Paper that the real Minecraft client can join. The Claude API is replaced inside every Node program it starts.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFromRoot } from "@civ/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "sk-ant-api03-synthetic-hidden-key-0123456789";
const PERSONAL_KEY = "sk-ant-usr01-synthetic-hidden-key-0123456789";
const windows = process.platform === "win32";
const git = "C:\\Program Files\\Git";
/** A path as the script prints it: Git Bash takes "C:/a" and prints "/c/a". */
const shown = (path: string) =>
  windows
    ? path.replaceAll("\\", "/").replace(/^(\w):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    : path;
const scriptFile = resolveFromRoot("scripts/solo-run.sh");
const script = shown(scriptFile);
const demoFile = resolveFromRoot("demo/demo-solo.json");
const lock = windows
  ? spawnSync(`${git}\\bin\\bash.exe`, ["-c", 'cygpath -w "/tmp/civ-solo-run-$(id -u)"'], {
      encoding: "utf8",
    }).stdout.trim()
  : `/tmp/civ-solo-run-${process.getuid?.()}`;

/** Git Bash itself can answer 130 for a program that got Ctrl+C, also when that ended well. */
const afterCtrlC = windows ? [0, 130] : [0];
/** For what does not depend on the system. It would make the tests on Windows minutes longer: SOLO_RUN_ALL=1 runs it there too. */
const more = it.skipIf(windows && !process.env.SOLO_RUN_ALL);

type Demo = {
  runMinutes: number;
  spend: { maxRequestsPerRun: number; spendAllowanceUsd: number };
  citizens: Array<{
    model: string;
    limits: { maxRequests: number; spendAllowanceUsd?: number };
  }>;
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const TERMINAL = `
import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
while True:
    ready, _, _ = select.select([fd, 0], [], [])
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        os.write(fd, os.read(0, 65536))
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

/** The same in the Perl that comes with Git for Windows, where Python has no terminals. */
const TERMINAL_WINDOWS = `
use strict; use warnings; use POSIX ":sys_wait_h";
my %before = map { $_ => 1 } glob "/dev/pty*";
open(my $screen, "+<", "/dev/ptmx") or die "ptmx: $!";
my ($name) = grep { !$before{$_} } glob "/dev/pty*";
my $pid = fork;
if (!$pid) {
  POSIX::setsid();
  open(my $terminal, "+<", $name) or die "$name: $!";
  POSIX::dup2(fileno $terminal, $_) for 0 .. 2;
  POSIX::close($_) for 3 .. 9;
  exec @ARGV or die;
}
my ($status, $typing) = (undef, 1);
while (1) {
  my $want = "";
  vec($want, fileno $screen, 1) = 1;
  vec($want, 0, 1) = 1 if $typing;
  my $ready = select($want, undef, undef, 0.2);
  if ($ready > 0 && vec($want, fileno $screen, 1)) {
    last unless sysread $screen, my $data, 65536;
    syswrite STDOUT, $data;
  }
  if ($ready > 0 && $typing && vec($want, 0, 1)) {
    if (sysread STDIN, my $data, 65536) { syswrite $screen, $data } else { $typing = 0 }
  }
  last if $ready == 0 && defined $status;
  $status = $? if !defined $status && waitpid($pid, WNOHANG) == $pid;
}
if (!defined $status) { waitpid($pid, 0); $status = $? }
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
`;

/** When the stand-in for Paper ends by itself: while it starts, or once Atlas or the demo has to do with it. */
type Dies = "download" | "start" | "join" | "dry land" | "demo";

/** Java and Paper: knows its version, says Done, lets Atlas join, answers the console, and stops on "stop". */
const paper = (minecraft: string, dir: string, standsIn: string, dies?: Dies) => `
import { createRequire } from "node:module";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const require = createRequire(${JSON.stringify(minecraft)});
const version = "1.21.11";
const registry = require("prismarine-registry")(version);
const Chunk = require("prismarine-chunk")(registry);
const settings = readFileSync("server.properties", "utf8");
writeFileSync(${JSON.stringify(join(dir, "server.json"))}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), settings, cache: existsSync("cache/mojang_1.21.11.jar") }));
const die = () => { console.log("Pretend reason why Paper ended"); process.exit(1); };
if (${dies === "download"}) console.log("Failed to download mojang_1.21.11.jar");
if (${dies === "start" || dies === "download"}) die();
let placed = false;
const server = require("minecraft-protocol").createServer({
  version, "online-mode": false, host: "127.0.0.1", port: Number(/server-port=(\\d+)/.exec(settings)[1]),
});
server.on("listening", () => console.log("Done (1.0s)!"));
server.on("connection", () => { if (placed) die(); });
server.on("playerJoin", (client) => {
  if (${dies === "join"}) die();
  client.write("login", { ...registry.loginPacket, entityId: 1 });
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    const chunk = new Chunk({ minY: -64, worldHeight: 384 });
    for (let i = 0; i < 256; i++) chunk.setBlockStateId({ x: i % 16, y: 63, z: i >> 4 }, registry.blocksByName.grass_block.defaultState);
    client.write("map_chunk", { x, z, heightmaps: [], chunkData: chunk.dump(), blockEntities: [], skyLightMask: [], blockLightMask: [], emptySkyLightMask: [], emptyBlockLightMask: [], skyLight: [], blockLight: [] });
  }
  client.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
  client.write("position", { teleportId: 1, x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {} });
});
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(join(dir, "console.txt"))}, line + "\\n");
  if (line === "stop") process.exit(0);
  if (${dies === "dry land"} && line.startsWith("execute")) die();
  if (${dies === "demo"} && line.startsWith("time")) placed = true;
  if (line.startsWith("execute") && !line.includes("unless block ~ ~ ~ minecraft:${standsIn} ")) console.log("[Server] " + line.split(" run say ")[1]);
});
`;

type Setup = { standsIn?: string; accepted?: boolean; dies?: Dies };
function setup({ standsIn = "air", accepted = true, dies }: Setup = {}) {
  const dir = mkdtempSync(join(tmpdir(), "civ solo script "));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // Leave the operator's own file as it was.
  if (existsSync(demoFile)) {
    renameSync(demoFile, `${demoFile}.test-backup`);
    cleanups.push(() => renameSync(`${demoFile}.test-backup`, demoFile));
  }
  cleanups.push(() => rmSync(demoFile, { force: true }));

  const mineflayer = createRequire(
    resolveFromRoot("packages/minecraft-adapter/package.json"),
  ).resolve("mineflayer");
  writeFileSync(join(dir, "paper.mjs"), paper(mineflayer, dir, standsIn, dies));
  mkdirSync(join(dir, "bin"));
  const command = (name: string, text: string) =>
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  command(
    "java",
    `[ "$1" != -version ] || { echo 'openjdk version "21.0.5"' >&2; exit 0; }\nNODE_OPTIONS= exec node '${join(dir, "paper.mjs")}'`,
  );
  // Like pnpm with a question: it must not get the terminal.
  command("pnpm", `[ ! -t 0 ] || exit 1\nulimit -H -c > '${join(dir, "core.txt")}'`);
  command("caffeinate", `echo "$*" > '${join(dir, "caffeinate.txt")}'`);
  const asked = join(dir, "asked.jsonl");
  writeFileSync(
    join(dir, "api.mjs"),
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (input, init) => {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ url: String(input), authorization: new Headers(init.headers).get("authorization") }) + "\\n");
  return Response.json({ type: "error", error: { type: "authentication_error", message: "x" } }, { status: 401 });
};`,
  );
  writeFileSync(join(dir, "terminal"), windows ? TERMINAL_WINDOWS : TERMINAL);
  writeFileSync(join(dir, "paper.jar"), "not a real jar");
  if (accepted) writeFileSync(join(dir, "eula.txt"), "#By the owner\r\neula=true\r\n");
  mkdirSync(join(dir, "tmp"));
  const env = {
    // On Windows the name can be Path, and there must not be two of them.
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$/i.test(name))),
    PATH: [
      join(dir, "bin"),
      ...(windows ? [`${git}\\usr\\bin`, `${git}\\mingw64\\bin`] : []),
      process.env.PATH,
    ].join(delimiter),
    TMPDIR: shown(join(dir, "tmp")),
    NODE_OPTIONS: `--import ${pathToFileURL(join(dir, "api.mjs")).href}`,
    // Left over from something else: the script must not use them.
    CIV_APPROVE_PAID_RUN: "solo-1",
    DEMO_KEY_ATLAS: "sk-ant-api03-left-over",
  };
  const start = (program = ["bash", script], after: string[] = []) => {
    const child = spawn(
      windows ? `${git}\\usr\\bin\\perl.exe` : "python3",
      [join(dir, "terminal"), ...program, shown(join(dir, "paper.jar")), ...after],
      { env },
    );
    const run = {
      said: "",
      type: (text: string) => void child.stdin.write(text),
      close: () => void child.kill("SIGKILL"),
      ended: new Promise<number | null>((resolve) => child.once("close", resolve)),
      hears: (text: string | RegExp, ms = 60_000) =>
        vi.waitFor(() => expect(run.said).toMatch(text), { timeout: ms, interval: 100 }),
    };
    child.stdout.on("data", (data: Buffer) => (run.said += data.toString()));
    child.stderr.on("data", (data: Buffer) => (run.said += data.toString()));
    cleanups.push(run.close);
    return run;
  };
  const name = async (run: ReturnType<typeof start>) => {
    await run.hears(/type its name: solo-[\d-]+\s/);
    const id = /type its name: (solo-[\d-]+)/.exec(run.said)![1]!;
    cleanups.push(() =>
      rmSync(resolveFromRoot(`data/demo/${id}`), { recursive: true, force: true }),
    );
    return id;
  };
  const nothingLeft = () => {
    expect(readdirSync(join(dir, "tmp")).filter((name) => name.startsWith("civ-solo"))).toEqual([]);
    expect(existsSync(lock)).toBe(false);
  };
  return { dir, env, start, name, asked, nothingLeft, command };
}

/** The project in another folder, with spaces in its path. Only what the script and the demo need. */
function copyProject(dir: string): string {
  const copy = join(dir, "my own project");
  const root = resolveFromRoot("");
  for (const part of ["apps", "packages", "scripts", "demo"])
    cpSync(join(root, part), join(copy, part), {
      recursive: true,
      verbatimSymlinks: true,
      // On Windows the links of pnpm hold whole paths, so those between our own packages must be made to point into the copy.
      filter: (from, to) => {
        if (!windows || !lstatSync(from).isSymbolicLink()) return true;
        const target = relative(root, realpathSync(from));
        symlinkSync(join(target.startsWith("node_modules") ? root : copy, target), to, "junction");
        return false;
      },
    });
  for (const file of ["package.json", "pnpm-workspace.yaml", "tsconfig.base.json"])
    cpSync(resolveFromRoot(file), join(copy, file));
  symlinkSync(resolveFromRoot("node_modules"), join(copy, "node_modules"), "junction");
  rmSync(join(copy, "demo/demo-solo.json"), { force: true });
  return copy;
}

/** A Claude that answers. `after` runs once the given number of requests was answered. */
const answering = (asked: string, after = "") => `import { appendFileSync } from "node:fs";
let count = 0;
globalThis.fetch = async (input, init) => {
  count += 1;
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ url: String(input) }) + "\\n");
  ${after}
  return Response.json({
    id: "msg_" + count, type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
    content: [{ type: "text", text: JSON.stringify({ goal: "observe", priority: 1, reason: "look around" }) }],
    usage: { input_tokens: 2000, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard" },
  }, { headers: { "request-id": "req_" + count } });
};
`;

function filesIn(path: string): string[] {
  return statSync(path).isDirectory()
    ? readdirSync(path).flatMap((name) => filesIn(join(path, name)))
    : [path];
}

it("checks for the Node.js versions that package.json asks for", () => {
  const { engines } = JSON.parse(readFileSync(resolveFromRoot("package.json"), "utf8"));
  expect(readFileSync(scriptFile, "utf8")).toContain(`package.json: ${engines.node}\n`);
});

describe.skipIf(windows && !existsSync(git))("scripts/solo-run.sh", () => {
  it("does the whole run after the owner has typed its name and the key", async () => {
    const { dir, start, name, nothingLeft } = setup({ accepted: false });
    mkdirSync(join(dir, "cache"));
    writeFileSync(join(dir, "cache", "mojang_1.21.11.jar"), "left by an earlier start of Paper");
    writeFileSync(demoFile, '{"mine":true}');
    const run = start();
    await run.hears("https://aka.ms/MinecraftEULA");
    expect(run.said).not.toContain("type its name");
    run.type("yes\n");
    const id = await name(run);
    expect(existsSync(join(dir, "server.json"))).toBe(false);
    run.type(`${id}\n`);
    await run.hears("Paste your Claude API key");
    // Copied with a line break in front.
    run.type(`\n${KEY}\n`);
    await run.hears("Putting Atlas in the world");
    expect(run.said).toContain("That line was empty");
    expect(run.said.match(/press Ctrl\+C, and then Enter if nothing happens/g)).toHaveLength(3);
    // Windows has no core files.
    if (!windows) expect(readFileSync(join(dir, "core.txt"), "utf8")).toBe("0\n");

    const second = start();
    expect(await second.ended).toBe(1);
    expect(second.said).toContain("already going on this computer");
    expect(existsSync(lock)).toBe(true);

    await run.hears(/Simulation ready[\s\S]*stops in 20\.0 minutes/);
    const listed = (
      windows
        ? spawnSync("powershell", [
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | ForEach-Object CommandLine",
          ])
        : spawnSync("ps", ["-eo", "args"])
    ).stdout.toString();
    expect(run.said).toContain("join 127.0.0.1:25632 then");
    expect(listed).toContain("apps/orchestrator/src/demo/cli.ts demo/demo-solo.json");
    expect(listed).not.toContain(KEY);
    if (process.platform === "linux") {
      for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
        let environment = "";
        try {
          environment = readFileSync(`/proc/${pid}/environ`, "utf8");
        } catch {
          // It has ended, or belongs to somebody else.
        }
        expect(environment.includes(KEY)).toBe(false);
      }
    }

    const demo = JSON.parse(readFileSync(demoFile, "utf8"));
    const example = JSON.parse(
      readFileSync(resolveFromRoot("demo/demo-solo.example.json"), "utf8"),
    );
    expect(demo).toEqual({ ...example, runId: id, paidRequests: demo.paidRequests });
    expect(demo.spend.spendAllowanceUsd).toBe(0.25);
    expect(demo.paidRequests.maxRequests).toBe(40);
    const left = Date.parse(demo.paidRequests.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(28 * 60_000);
    expect(left).toBeLessThan(30 * 60_000);
    const server = JSON.parse(readFileSync(join(dir, "server.json"), "utf8"));
    expect(server.settings).toContain("server-ip=127.0.0.1\n");
    expect(server.cache).toBe(true);

    run.type("\u0003");
    expect(afterCtrlC).toContain(await run.ended);
    expect(run.said).toContain("Model accounting");
    expect(run.said).toContain(`# Run ${id}`);
    expect(run.said).toContain("Server stopped, world deleted.");
    expect(run.said).not.toContain(KEY);
    nothingLeft();
    const data = resolveFromRoot(`data/demo/${id}`);
    expect(readFileSync(join(data, "report.txt"), "utf8")).toContain(`# Run ${id}`);
    expect(readFileSync(join(data, "earlier-demo-solo.json"), "utf8")).toBe('{"mine":true}');
    for (const file of [demoFile, ...filesIn(data), ...filesIn(dir)])
      expect(readFileSync(file).includes(KEY), file).toBe(false);
    const console = readFileSync(join(dir, "console.txt"), "utf8").trim().split("\n");
    expect(console.slice(1)).toEqual(["time set day", "stop"]);
    expect(readFileSync(join(dir, "caffeinate.txt"), "utf8")).toMatch(/^-i -w \d+$/m);
  }, 180_000);

  it.each([
    ["another name", "solo-1\n", undefined, "Not approved"],
    ["only Enter", "\n", undefined, "Not approved"],
    ["a subscription token", undefined, "sk-ant-oat01-abc\n", "not a Claude Console API key"],
    ["an admin key", undefined, "sk-ant-admin01-abc\n", "not a Claude Console API key"],
    ["a key with a space at its end", undefined, `${KEY} \n`, "stray character"],
    ["five empty lines for the key", undefined, "\n\n\n\n\n", "not a Claude Console API key"],
  ])(
    "starts nothing after %s",
    async (_case, typed, key, says) => {
      const { dir, start, name, nothingLeft } = setup();
      const run = start();
      const id = await name(run);
      run.type(typed ?? `${id}\n`);
      if (key) {
        await run.hears("Paste your Claude API key");
        run.type(key);
      }
      expect(await run.ended).toBe(1);
      expect(run.said).toContain(says);
      expect(existsSync(join(dir, "server.json"))).toBe(false);
      expect(existsSync(demoFile)).toBe(false);
      nothingLeft();
    },
    60_000,
  );

  it.each([
    ["the name", (_id: string) => "solo-1\necho left-over\necho more\n"],
    ["the key", (id: string) => `${id}\nsk-ant-oat01-abc\necho left-over\necho more\n`],
  ])(
    "leaves nothing of a paste at %s for the owner's shell, and the terminal as it was",
    async (_case, paste) => {
      const { start, name, nothingLeft } = setup();
      const shell = `before=$(stty -g); bash '${script}' "$0"; IFS= read -r -t 3 rest
[ "$(stty -g)" = "$before" ] && echo "same terminal, rest=[$rest]"`;
      const run = start(["bash", "-c", shell]);
      run.type(paste(await name(run)));
      await run.ended;
      expect(run.said).toContain("Nothing was started");
      expect(run.said).toContain("same terminal, rest=[]");
      nothingLeft();
    },
    60_000,
  );

  more.each([
    ["model", (demo: Demo) => (demo.citizens[0]!.model = "claude-opus-5-5")],
    ["run length", (demo: Demo) => (demo.runMinutes = 60)],
    ["requests of the run", (demo: Demo) => (demo.spend.maxRequestsPerRun = 80)],
    ["requests of Atlas", (demo: Demo) => (demo.citizens[0]!.limits.maxRequests = 80)],
    ["dollars of the run", (demo: Demo) => (demo.spend.spendAllowanceUsd = 2)],
    ["dollars of Atlas", (demo: Demo) => delete demo.citizens[0]!.limits.spendAllowanceUsd],
    ["citizens", (demo: Demo) => demo.citizens.push(demo.citizens[0]!)],
  ])(
    "asks for no approval when the demo file has other %s than the owner is told",
    async (_what, change) => {
      const { dir, start, nothingLeft } = setup();
      // A copy of what the script needs so far, so that no other test sees the changed file.
      const copy = join(dir, "project");
      cpSync(resolveFromRoot("scripts"), join(copy, "scripts"), { recursive: true });
      mkdirSync(join(copy, "demo"));
      const example = "demo/demo-solo.example.json";
      const demo = JSON.parse(readFileSync(resolveFromRoot(example), "utf8")) as Demo;
      change(demo);
      writeFileSync(join(copy, example), JSON.stringify(demo));
      const run = start(["bash", shown(join(copy, "scripts/solo-run.sh"))]);
      // Without the check it would wait for the name.
      await run.hears(/is not the run this script describes|type its name/);
      expect(run.said).not.toContain("type its name");
      expect(await run.ended).toBe(1);
      nothingLeft();
    },
    60_000,
  );

  it.each(["v20.19.0", "v22.13.1", "v23.5.0"])(
    "asks nothing when Node.js is %s",
    async (version) => {
      const { start, command, nothingLeft } = setup({ accepted: false });
      command(
        "node",
        `[ "$1" != --version ] || { echo ${version}; exit 0; }\nexec '${process.execPath}' "$@"`,
      );
      const run = start();
      await run.hears(/is too old|MinecraftEULA/);
      expect(run.said).toContain(`Node.js ${version} is too old`);
      expect(await run.ended).toBe(1);
      nothingLeft();
    },
    60_000,
  );

  more(
    "does not say that the world is deleted when it is not",
    async () => {
      const { dir, start, name, command } = setup();
      command("rm", "exit 1");
      command("java", `[ "$1" != -version ] || echo 'openjdk version "21.0.5"' >&2`);
      const run = start();
      const id = await name(run);
      run.type(`${id}\n`);
      await run.hears("Paste your Claude API key");
      run.type(`${KEY}\n`);
      expect(await run.ended).toBe(1);
      expect(run.said).toContain(`Could not delete ${shown(join(dir, "tmp"))}`);
      expect(run.said).not.toContain("world deleted");
      expect(existsSync(lock)).toBe(false);
    },
    60_000,
  );

  more.each(["no", "", "y"])(
    "starts nothing, and asks for no approval, when the EULA is answered with '%s'",
    async (answer) => {
      const { dir, start, nothingLeft } = setup({ accepted: false });
      // Only the owner's own "true" counts.
      writeFileSync(join(dir, "eula.txt"), "#eula=true\neula=false\n");
      const run = start();
      await run.hears("https://aka.ms/MinecraftEULA");
      run.type(`${answer}\n`);
      expect(await run.ended).toBe(1);
      expect(run.said).toContain("EULA not accepted");
      expect(run.said).not.toContain("type its name");
      expect(existsSync(join(dir, "server.json"))).toBe(false);
      nothingLeft();
    },
    60_000,
  );

  more(
    "does not ask about the EULA again when it was accepted next to the Paper file",
    async () => {
      const { start, name, nothingLeft } = setup();
      const run = start();
      await name(run);
      expect(run.said).not.toContain("EULA");
      run.type("\n");
      expect(await run.ended).toBe(1);
      nothingLeft();
    },
    60_000,
  );

  more.each(["water", "seagrass"])(
    "spends nothing when Atlas stands in %s",
    async (standsIn) => {
      const { start, name, asked, nothingLeft } = setup({ standsIn });
      const run = start();
      const id = await name(run);
      run.type(`${id}\n`);
      await run.hears("Paste your Claude API key");
      run.type(`${KEY}\n`);
      expect(await run.ended).toBe(1);
      expect(run.said).toContain("not on dry land");
      expect(run.said).toContain("Nothing was spent.");
      expect(existsSync(asked)).toBe(false);
      expect(existsSync(demoFile)).toBe(false);
      nothingLeft();
    },
    120_000,
  );

  it("stops everything when the window is closed", async () => {
    const { dir, start, name, nothingLeft } = setup();
    const run = start();
    const id = await name(run);
    run.type(`${id}\n`);
    await run.hears("Paste your Claude API key");
    run.type(`${KEY}\n`);
    await run.hears("Simulation ready");
    run.close();
    await vi.waitFor(nothingLeft, { timeout: 90_000, interval: 200 });
    const { pid } = JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { pid: number };
    expect(() => process.kill(pid, 0)).toThrow();
    // It was told to stop, not cut off.
    expect(readFileSync(join(dir, "console.txt"), "utf8")).toMatch(/\nstop\n$/);
  }, 180_000);

  it("ends the run by itself, with the report, when Paper crashes (with a personal key)", async () => {
    const { dir, start, name, nothingLeft } = setup();
    const run = start();
    const id = await name(run);
    run.type(`${id}\n`);
    await run.hears("Paste your Claude API key");
    run.type(`${PERSONAL_KEY}\n`);
    await run.hears(/stops in 20\.0 minutes/);
    const { pid } = JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { pid: number };
    process.kill(pid, "SIGKILL");
    await run.hears("Paper stopped by itself, so this run ends now", 20_000);
    expect(await run.ended).toBe(1);
    expect(run.said).toContain(`# Run ${id}`);
    expect(run.said).toContain("Model accounting");
    expect(run.said).not.toContain(PERSONAL_KEY);
    const data = resolveFromRoot(`data/demo/${id}`);
    expect(readFileSync(join(data, "report.txt"), "utf8")).toContain(`# Run ${id}`);
    expect(readFileSync(join(data, "server.log"), "utf8")).toContain("Done (1.0s)!");
    nothingLeft();
  }, 120_000);

  more.each(["start", "join", "dry land", "demo"] as const)(
    "says that Paper stopped, and keeps its log, when it does so at: %s",
    async (dies) => {
      const { start, name, asked, nothingLeft } = setup({ dies });
      const run = start();
      const id = await name(run);
      run.type(`${id}\n`);
      await run.hears("Paste your Claude API key");
      run.type(`${KEY}\n`);
      expect(await run.ended).toBe(1);
      expect(run.said).toContain("Paper stopped by itself");
      expect(run.said).toContain("Pretend reason why Paper ended");
      expect(run.said).not.toMatch(/could not join|not on dry land|The report follows/);
      if (dies === "demo") expect(run.said).toContain("You cannot start it by hand for this run");
      else expect(run.said).toContain("Nothing was spent.");
      const log = resolveFromRoot(`data/demo/${id}/server.log`);
      expect(run.said).toContain(`Paper's whole log: ${shown(log)}`);
      expect(readFileSync(log, "utf8")).toContain("Pretend reason why Paper ended");
      expect(existsSync(asked)).toBe(false);
      nothingLeft();
    },
    120_000,
  );

  it.each([
    ["before the Paper file", true],
    ["after it", false],
  ])(
    "rehearses for free with the option %s, whatever keys are around",
    async (_where, before) => {
      const { dir, env, start, asked, nothingLeft } = setup({ accepted: false });
      const copy = copyProject(dir);
      const names = ["DEMO_KEY_ATLAS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
      writeFileSync(join(copy, ".env"), names.map((n) => `${n}=${KEY}\n`).join(""));
      Object.assign(env, {
        ...Object.fromEntries(names.map((n) => [n, KEY])),
        REHEARSAL: "",
        TYPED: "x",
        KEY,
      });
      // Every Node program says at its end what it was, which keys it had, and whether it could have asked.
      const seen = join(dir, "seen.jsonl");
      writeFileSync(
        join(dir, "api.mjs"),
        `${readFileSync(join(dir, "api.mjs"), "utf8")}
process.on("exit", () => appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(1), key: ${JSON.stringify(names)}.some((n) => process.env[n]), fetch: String(globalThis.fetch) }) + "\\n"));`,
      );
      const file = shown(join(copy, "scripts/solo-run.sh"));
      const run = before
        ? start(["bash", file, "--rehearsal"])
        : start(["bash", file], ["--rehearsal"]);
      await run.hears("https://aka.ms/MinecraftEULA");
      run.type("yes\n");
      expect(await run.ended).toBe(0);
      expect(run.said).not.toMatch(/type its name|Paste your|Starting\. Watch|Simulation ready/);
      const parts = [...run.said.matchAll(/^ {2}worked: (.*?)\r?$/gm)].map(([, part]) => part);
      expect(parts).toEqual([
        "Node.js, pnpm, Java, the ports and the demo file",
        "starting Paper with a new world",
        "putting Atlas in the world",
        "the check for dry land",
        "taking Atlas out again",
        "stopping the server",
        "deleting the world",
      ]);
      expect(run.said).toContain("Everything worked. No AI was used and nothing was spent.");
      expect(run.said).not.toContain(KEY);
      const programs = readFileSync(seen, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; key: boolean; fetch: string });
      const demos = programs.filter(({ args }) => /demo[\\/]cli\.ts$/.test(args[0] ?? ""));
      expect(demos.map(({ args }) => args.slice(1))).toEqual([
        ["--place", "demo/demo-solo.example.json"],
      ]);
      expect(demos[0]!.fetch).toContain("no_API_in_a_rehearsal");
      expect(programs.some(({ key }) => key)).toBe(false);
      expect(existsSync(asked)).toBe(false);
      expect(existsSync(join(copy, "demo/demo-solo.json"))).toBe(false);
      expect(existsSync(join(copy, "data/demo"))).toBe(false);
      nothingLeft();
    },
    120_000,
  );

  it("says in a rehearsal how far it got when Paper does not start", async () => {
    const { dir, start, nothingLeft } = setup({ dies: "download" });
    const copy = copyProject(dir);
    const run = start(["bash", shown(join(copy, "scripts/solo-run.sh")), "--rehearsal"]);
    expect(await run.ended).toBe(1);
    expect(run.said).toContain("Paper could not download Minecraft's server file");
    expect(run.said).toContain("worked: Node.js, pnpm, Java");
    expect(run.said).not.toContain("worked: starting Paper");
    expect(run.said).not.toContain("Everything worked");
    expect(run.said).toContain("It did not get through");
    const [kept] = readdirSync(join(copy, "data/demo"));
    expect(kept).toMatch(/^rehearsal-/);
    expect(existsSync(join(copy, "data/demo", kept!, "server.log"))).toBe(true);
    nothingLeft();
  }, 60_000);

  it.each([[["--rehearse"]], [["--rehearsal", "--paid"]], [["other.jar"]]])(
    "asks nothing and starts nothing with %s",
    async (words) => {
      const { dir, start, nothingLeft } = setup();
      const run = start(["bash", script, ...words]);
      expect(await run.ended).toBe(1);
      expect(run.said).toMatch(/Unknown option|not two/);
      expect(run.said).not.toContain("type its name");
      expect(existsSync(join(dir, "server.json"))).toBe(false);
      nothingLeft();
    },
    30_000,
  );

  more(
    "stops asking at 40 requests, also in a project folder with spaces",
    async () => {
      const { dir, start, name, asked, nothingLeft } = setup();
      const copy = copyProject(dir);
      // The real pause between two decisions would make this test take 40 minutes.
      const example = join(copy, "demo/demo-solo.example.json");
      const demo = JSON.parse(readFileSync(example, "utf8"));
      writeFileSync(example, JSON.stringify({ ...demo, decisionCooldownSeconds: 1 }));
      writeFileSync(join(dir, "api.mjs"), answering(asked));
      const run = start(["bash", shown(join(copy, "scripts/solo-run.sh"))]);
      const id = await name(run);
      run.type(`${id}\n`);
      await run.hears("Paste your Claude API key");
      run.type(`${KEY}\n`);
      await run.hears("The request limit of this run is reached", 240_000);
      // Long enough for several more decisions.
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const requests = readFileSync(asked, "utf8").trim().split("\n");
      expect(requests).toHaveLength(40);
      for (const line of requests)
        expect(JSON.parse(line).url).toMatch(/^https:\/\/api\.anthropic\.com\//);
      run.type("\u0003");
      expect(afterCtrlC).toContain(await run.ended);
      expect(readFileSync(join(copy, "data/demo", id, "report.txt"), "utf8")).toContain(
        `# Run ${id}`,
      );
      expect(existsSync(resolveFromRoot(`data/demo/${id}`))).toBe(false);
      nothingLeft();
    },
    360_000,
  );

  more(
    "stops asking when the approval has expired",
    async () => {
      const { dir, start, name, asked, nothingLeft } = setup();
      const copy = copyProject(dir);
      const example = join(copy, "demo/demo-solo.example.json");
      const demo = JSON.parse(readFileSync(example, "utf8"));
      writeFileSync(example, JSON.stringify({ ...demo, decisionCooldownSeconds: 1 }));
      // The approval lasts longer than the run, so the clock jumps past it after the third answer.
      writeFileSync(
        join(dir, "api.mjs"),
        answering(
          asked,
          `if (count === 3) { const real = Date; const now = () => real.now() + 31 * 60_000; globalThis.Date = class extends real { constructor(...a) { a.length ? super(...a) : super(now()); } static now() { return now(); } }; }`,
        ),
      );
      const run = start(["bash", shown(join(copy, "scripts/solo-run.sh"))]);
      run.type(`${await name(run)}\n`);
      await run.hears("Paste your Claude API key");
      run.type(`${KEY}\n`);
      await run.hears(/approval has expired[\s\S]*The time in "expiresAt" has passed/, 120_000);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(readFileSync(asked, "utf8").trim().split("\n")).toHaveLength(3);
      run.type("\u0003");
      expect(afterCtrlC).toContain(await run.ended);
      nothingLeft();
    },
    240_000,
  );

  it("refuses an approval that is not typed in a terminal", () => {
    const { env, dir } = setup();
    const { status, stderr } = spawnSync(
      windows ? `${git}\\bin\\bash.exe` : "bash",
      [script, shown(join(dir, "paper.jar"))],
      {
        env,
        input: `solo-1\n${KEY}\n`,
        encoding: "utf8",
      },
    );
    expect(status).toBe(1);
    expect(stderr).toContain("Start this yourself in a Terminal window");
  });
});
