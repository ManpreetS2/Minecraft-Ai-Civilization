// Round 24 verdict evaluator (QA only). usage: node evaluate.mjs <out-dir> <candidate-sha> <qa-sha> [owner-waiver-file]
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [out, candidate, qa, waiver] = process.argv.slice(2);
const matrix = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "matrix.json"), "utf8"));
const clean = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const results = new Map();
const blockers = [];
const lines = [];
const counts = [];
for (const suite of matrix.suites) {
  const file = join(out, `${suite.id}.json`);
  const tests = [];
  if (existsSync(file)) {
    for (const f of JSON.parse(readFileSync(file, "utf8")).testResults) {
      for (const a of f.assertionResults) tests.push({ title: a.title, status: a.status, failure: clean((a.failureMessages ?? []).join("\n")) });
      if (f.status === "failed" && f.assertionResults.length === 0) blockers.push(`${suite.id}: test file failed to load: ${clean(f.message ?? "").slice(0, 200)}`);
    }
  }
  results.set(suite.id, tests);
  const passed = tests.filter((t) => t.status === "passed").length;
  counts.push(`| ${suite.id} | ${passed}/${tests.length} | ${suite.total} | ${suite.origin} |`);
  if (tests.length !== suite.total) blockers.push(`${suite.id}: ran ${tests.length} tests, matrix requires ${suite.total}`);
}
const pick = (suite, id) => (results.get(suite) ?? []).filter((t) => t.title === id || t.title.startsWith(`${id} `));
const allPass = (ref) => { const [s, id] = ref.split(":"); const t = pick(s, id); return t.length > 0 && t.every((x) => x.status === "passed"); };
const waived = Boolean(waiver && existsSync(waiver) && readFileSync(waiver, "utf8").trim());
for (const suite of matrix.suites) {
  for (const t of results.get(suite.id)) {
    if (t.status === "passed") continue;
    const rule = matrix.adjudicated.find((r) => r.suite === suite.id && (t.title.startsWith(`${r.id} `) || t.title === r.id));
    const head = `${suite.id} ${t.title.slice(0, 110)}`;
    if (t.status !== "failed") { blockers.push(`${head}: not executed (${t.status})`); continue; }
    if (rule) {
      const same = rule.expect.every((s) => t.failure.includes(s));
      const missing = rule.successors.filter((ref) => !allPass(ref));
      if (!same) blockers.push(`${head}: fails DIFFERENTLY from its adjudication`);
      else if (missing.length) blockers.push(`${head}: adjudicated (${rule.class}) but the real property is NOT established; successors not green: ${missing.join(", ")}`);
      else lines.push(`| ${suite.id} ${rule.id} | accepted historical red | ${rule.class} | ${rule.successors.join(", ")} |`);
      continue;
    }
    if (matrix.ownerWaivable.some((r) => r.suite === suite.id && t.title.startsWith(`${r.id} `))) {
      if (waived) { lines.push(`| ${suite.id} ${t.title.split(" ")[0]} | DEFERRED / NOT IMPLEMENTED (excluded from the V1 gate, not a pass) | owner scope adjudication sha256 ${createHash("sha256").update(readFileSync(waiver)).digest("hex")} | HUNT-8 stays required |`); continue; }
      blockers.push(`${head}: production hunting capability absent and no written owner scope adjudication supplied`); continue;
    }
    blockers.push(`${head}: required assertion failed`);
  }
}
const commands = readFileSync(join(out, "commands.tsv"), "utf8").trim().split("\n").map((l) => l.split("\t"));
for (const [name, code, kind, cmd] of commands) if (kind === "gate" && code !== "0") blockers.push(`gate ${name} exit ${code}: ${cmd}`);
const gatesRan = commands.some((c) => c[2] === "gate");
// Windows is the only release platform (owner directive): a clean run elsewhere is supplementary evidence, never acceptance.
const host = existsSync(join(out, "host.json")) ? JSON.parse(readFileSync(join(out, "host.json"), "utf8")) : undefined;
const native = host?.platform === "win32";
const verdict = blockers.length ? "CHANGES REQUIRED" : !gatesRan ? "INCOMPLETE (workspace gates were skipped)" : native ? "PASS FOR PROVISIONAL OFFLINE ACCEPTANCE" : "BLOCKED BY EXTERNAL DEPENDENCY (clean here, but native Windows evidence is required)";
const report = [
  `# Acceptance matrix`, ``, `Candidate \`${candidate}\`  QA \`${qa}\``, ``, `**Verdict: ${verdict}** (host ${host?.platform ?? "unrecorded"}; offline, simulated bodies; not live acceptance)`, ``,
  `| suite | passed/ran | required total | origin |`, `|---|---|---|---|`, ...counts, ``,
  `## Commands`, ``, `| step | exit | kind | command |`, `|---|---|---|---|`, ...commands.map((c) => `| ${c.join(" | ")} |`), ``,
  `## Adjudicated or waived reds`, ``, `| test | disposition | class | modern evidence |`, `|---|---|---|---|`, ...lines, ``,
  `## Release blockers (${blockers.length})`, ``, ...blockers.map((b) => `- ${b}`), ``,
].join("\n");
writeFileSync(join(out, "MATRIX.md"), report);
console.log(report);
process.exit(verdict.startsWith("PASS") ? 0 : verdict.startsWith("BLOCKED") ? 4 : 1);
