// Windows-native acceptance runner (QA only, offline). No bash, WSL or Docker.
// usage: node run-acceptance.mjs <40-hex-candidate> [--qa <ref>] [--waiver <file>] [--suites-only] [--out <dir>]
// Run from inside a clone that already has the candidate and QA commits fetched.
// exit: 0 PASS (native Windows only) | 1 CHANGES REQUIRED / INCOMPLETE | 2 BLOCKED (environment) | 3 QA integrity | 4 clean but non-Windows (supplementary)
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const sha = args.shift() ?? "";
const opt = { qa: "windows-backup/qa/c1-r24-acceptance", waiver: "", gates: true, out: "" };
const die = (code, message) => { console.error(message); process.exit(code); };
if (!/^[0-9a-f]{40}$/.test(sha)) die(3, "an exact 40-hex candidate commit is required");
while (args.length) {
  const a = args.shift();
  if (a === "--qa") opt.qa = args.shift(); else if (a === "--waiver") opt.waiver = resolve(args.shift()); else if (a === "--out") opt.out = resolve(args.shift());
  else if (a === "--suites-only") opt.gates = false; else die(3, `unknown option ${a}`);
}
const win = process.platform === "win32";
const env = { ...process.env, CI: "true", LLM_PROVIDER: "none", CLOUD_LLM_ENABLED: "false", AUTO_START_PAPER: "false" };
for (const k of Object.keys(env)) if (/^(OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API_KEY$|KEY_|CIV_APPROVE_|GIT_|NODE_OPTIONS$|SIM_CITIZEN_COUNT$)/i.test(k)) delete env[k];
// Byte-exact checkouts regardless of the machine's Git for Windows defaults.
const GIT = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.longpaths=true"];
const git = (cwd, ...a) => spawnSync("git", [...GIT, ...a], { cwd, env, maxBuffer: 1 << 28 });
const text = (r) => r.stdout.toString().trim();
const must = (r, code, what) => { if (r.status !== 0) die(code, `${what}: ${r.stderr?.toString() ?? r.error}`); return r; };
const repo = text(must(git(process.cwd(), "rev-parse", "--show-toplevel"), 3, "not a git repository"));
must(git(repo, "cat-file", "-e", `${sha}^{commit}`), 2, `candidate ${sha} is not available locally (fetch it first)`);
const qa = text(must(git(repo, "rev-parse", "--verify", `${opt.qa}^{commit}`), 3, `cannot resolve ${opt.qa}`));
if (process.platform === "darwin" && tmpdir().length > 60) die(3, "TMPDIR is too long for Unix sockets");
const base = mkdtempSync(join(tmpdir(), "c1r-"));
const tree = join(base, "t");
const out = opt.out || join(base, "out");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "commands.tsv"), "");
must(git(repo, "worktree", "add", "--detach", "-q", tree, sha), 2, "worktree add failed");

const quote = (s) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replaceAll('"', '\\"')}"`);
function step(name, kind, program, argv, cwd = tree) {
  const log = openSync(join(out, `${name}.log`), "w");
  // pnpm is a .cmd shim on Windows and needs a shell; node and git are real executables.
  const shell = win && program === "pnpm";
  const r = spawnSync(program, shell ? argv.map(quote) : argv, { cwd, env, shell, stdio: ["ignore", log, log] });
  closeSync(log);
  const code = r.status ?? 127;
  appendFileSync(join(out, "commands.tsv"), `${name}\t${code}\t${kind}\t${program} ${argv.join(" ").replace(/[\t\r\n|]+/g, " ")}\n`);
  console.log(`${name} exit ${code}`);
  return code;
}
const pnpmVersion = spawnSync("pnpm", ["--version"], { env, shell: win });
const host = { candidate: sha, candidateTree: text(git(tree, "rev-parse", "HEAD^{tree}")), qa, date: new Date().toISOString(), platform: process.platform, release: release(), arch: process.arch, node: process.version, pnpm: pnpmVersion.stdout?.toString().trim() };
writeFileSync(join(out, "host.json"), JSON.stringify(host, null, 2));
console.log(host);
const status = (label) => { const s = text(git(tree, "status", "--porcelain")); writeFileSync(join(out, `status-${label}.txt`), s); return s; };
if (status("fresh")) die(3, "fresh worktree is not clean");
const sourcesUnchanged = (when) => must(git(tree, "diff", "--quiet", "HEAD", "--", "apps", "packages", "scripts", "experiments", "tools"), 3, `production sources changed ${when}`);

if (step("install", "env", "pnpm", ["install", "--frozen-lockfile"]) !== 0) die(2, "BLOCKED BY EXTERNAL DEPENDENCY: install failed");
if (step("native-sqlite", "env", process.execPath, ["-e", "const D=require('better-sqlite3'); new D(':memory:').close()"], join(tree, "packages", "agent-core")) !== 0) die(2, "BLOCKED BY EXTERNAL DEPENDENCY: native SQLite did not load");
if (opt.gates) { // on the pristine candidate, before any QA overlay
  step("typecheck", "gate", "pnpm", ["typecheck"]);
  step("lint", "gate", "pnpm", ["lint"]);
  step("test", "gate", "pnpm", ["test", "--maxWorkers=2"]);
  step("test-security", "gate", "pnpm", ["test:security"]);
  step("action-audit", "gate", "pnpm", ["exec", "vitest", "run", "--config", "qa/action-audit/vitest.config.ts"]);
}
status("after-gates");
sourcesUnchanged("during the gates");

const matrix = JSON.parse(must(git(repo, "show", `${qa}:qa/c1-r24/matrix.json`), 3, "matrix missing").stdout.toString());
const dirs = matrix.suites.map((s) => s.dir);
for (const d of dirs) rmSync(join(tree, d), { recursive: true, force: true });
// Write raw blobs: `git archive` and checkout can rewrite line endings, cat-file cannot.
for (const line of text(must(git(repo, "ls-tree", "-r", "--full-tree", qa, "--", ...dirs), 3, "ls-tree failed")).split("\n")) {
  const [meta, path] = line.split("\t");
  const blob = meta.split(/\s+/)[2];
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  writeFileSync(join(tree, path), must(git(repo, "cat-file", "blob", blob), 3, `blob ${path}`).stdout);
}
for (const manifest of ["qa/c1-r22-food/BYTE-MANIFEST.txt", "qa/c1-r24/BYTE-MANIFEST.txt"]) {
  const rows = readFileSync(join(tree, manifest), "utf8").split("\n").filter(Boolean);
  for (const row of rows) {
    const [blob, path] = row.trim().split(/\s+/);
    if (!existsSync(join(tree, path)) || text(git(tree, "hash-object", "--no-filters", path)) !== blob) die(3, `QA INTEGRITY: ${path} differs from ${manifest}`);
  }
  console.log(`${manifest}: ${rows.length} files byte-identical`);
}
for (const s of matrix.suites) step(s.id, "suite", "pnpm", ["exec", "vitest", "run", "--config", `${s.dir}/vitest.config.ts`, "--reporter=default", "--reporter=json", `--outputFile.json=${join(out, `${s.id}.json`)}`]);
status("after-suites");
sourcesUnchanged("during the suites");
const verdict = spawnSync(process.execPath, [join(tree, "qa", "c1-r24", "evaluate.mjs"), out, sha, qa, ...(opt.waiver ? [opt.waiver] : [])], { cwd: tree, env, stdio: "inherit" });
console.log(`raw outputs: ${out}\nworktree kept at ${tree}`);
process.exit(verdict.status ?? 3);
