/**
 * Turns a smoke-test log (fixture-events.jsonl, see scripts/smoke) into one short page.
 * Read-only: `npx tsx apps/orchestrator/src/smoke-report.ts path/to/fixture-events.jsonl`
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

type Row = { t?: number; kind?: string; data?: Record<string, unknown> };

const MAX_FAILURE_ROWS = 10;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function parse(log: string): { rows: Row[]; unreadable: number } {
  const rows: Row[] = [];
  let unreadable = 0;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Row | null;
      if (row && typeof row.kind === "string") rows.push(row);
      else unreadable += 1;
    } catch {
      unreadable += 1;
    }
  }
  return { rows, unreadable };
}

/** Numbers vary between otherwise identical failures (positions, distances, counts). */
const reasonOf = (error: string): string =>
  error
    .replace(/-?\d+(\.\d+)?/g, "N")
    .replaceAll("|", "/")
    .replace(/\s+/g, " ")
    .slice(0, 100);

function blocksLine(rows: Row[]): string {
  const verify = rows.filter((row) => row.kind === "verify_blocks").at(-1)?.data;
  const expected = num(verify?.expected);
  const match = num(verify?.match);
  if (expected === undefined || match === undefined) {
    return `Blocks placed: **not verified** (${verify ? "no shelter site was recorded" : "no block check in the log"})`;
  }
  const standIn = num(verify?.torchStandIn) ?? 0;
  const note = standIn ? `, ${standIn} of them a plank where the torch goes` : "";
  return `Blocks placed: **${match + standIn} of ${expected}**${note}`;
}

/** How far the run got towards what issues #114 (lost crafting items) and #115 (downhill trips) ask for. */
function evidenceLines(rows: Row[]): string[] {
  const diag = rows.filter((row) => row.kind === "diag").map((row) => text(row.data?.line));
  if (!diag.length) return [];
  const some = (match: RegExp) => diag.filter((line) => match.test(line)).length;
  // Planks, sticks and the table itself are the recipes the hut needs that are made without a table.
  const byHand = some(/^\[diag craft\] item=(\w+_planks|stick|crafting_table) /);
  const paths = diag.filter((line) => line.startsWith("[diag path"));
  const downhill = paths.filter((line) => {
    const y = /first=[^,]+,([^,]+),.* last=[^,]+,([^,]+),/.exec(line);
    return y && Number(y[1]) - Number(y[2]) >= 4;
  }).length;
  return [
    "",
    "## Evidence for #114 and #115",
    "",
    `- #114: ${byHand} hand crafts (20 wanted), ${some(/^\[diag craft stuck\]/)} with items left behind, ${some(/logs-used-up/)} with logs used up.`,
    `- #115: ${paths.length} far trips, ${downhill} of them at least 4 blocks down (10 wanted), ${some(/^\[diag terrain/)} failures with the terrain recorded.`,
  ];
}

export function smokeReport(log: string): string {
  const parsed = parse(log);
  const { unreadable } = parsed;
  // The fixture appends: report only the last run in a reused work directory.
  const start = parsed.rows.map((row) => row.kind).lastIndexOf("paper_ready");
  const rows = parsed.rows.slice(Math.max(0, start));
  const steps = rows.filter((row) => row.kind === "step");
  const result = rows.filter((row) => row.kind === "result").at(-1)?.data;
  const last = rows.at(-1)?.t;
  const fatal = rows.find((row) => row.kind === "fatal")?.data;
  const deaths = rows.filter(
    // A death is one of these two, depending on whether the citizen respawns.
    (row) => row.kind === "event" && /^Citizen(Body)?Died$/.test(text(row.data?.type)),
  ).length;
  const unplanned = rows
    .filter((row) => row.kind === "death" && row.data?.planned !== true)
    .map((row) => `${text(row.data?.citizen)} at ${row.t ?? "?"} s (${text(row.data?.cause)})`);
  const interrupts = rows.filter((row) => row.kind === "threat_interrupt").length;
  const setupFailed = rows.some((row) => row.kind === "SETUP_FAILED");

  const outcome = fatal
    ? `crashed: ${reasonOf(text(fatal.error))}`
    : result
      ? result.built === true
        ? "shelter finished"
        : "shelter not finished"
      : "run cut off (no result line)";
  const lines = [
    "# Smoke test report",
    "",
    `Outcome: **${outcome}**`,
    blocksLine(rows),
    `Time: ${last === undefined ? "unknown" : `${Math.round(last / 6) / 10} minutes`}. Steps: ${steps.length}. Deaths: ${deaths}. Threat interrupts: ${interrupts}.`,
  ];
  if (unplanned.length)
    lines.push(`**FAILED: unplanned deaths: ${unplanned.length}.** ${unplanned.join("; ")}`);
  if (setupFailed) lines.push("**Setup failed:** citizens may still have been at spawn.");
  if (unreadable) lines.push(`${unreadable} log line(s) could not be read.`);

  const checked = rows.filter((row) => row.kind === "smoke_step").map((row) => row.data ?? {});
  if (checked.length) {
    lines.push("", "## Results", "", "| Step | Result | Detail |", "|---|---|---|");
    for (const row of checked) {
      const detail = text(row.detail).replaceAll("|", "/").slice(0, 200);
      lines.push(`| ${text(row.step)} | ${text(row.status)} | ${detail} |`);
    }
  }
  lines.push(...evidenceLines(rows));

  const failures = new Map<string, { code: string; reason: string; count: number; at: number }>();
  const phases = new Map<string, { calls: number; failed: number; ms: number; longest: number }>();
  for (const step of steps) {
    const data = step.data ?? {};
    const name = text(data.label).replace(/#\d+.*$/, "") || "unnamed";
    const phase = phases.get(name) ?? { calls: 0, failed: 0, ms: 0, longest: 0 };
    const ms = num(data.ms) ?? 0;
    phase.calls += 1;
    phase.ms += ms;
    phase.longest = Math.max(phase.longest, ms);
    phases.set(name, phase);
    if (data.success === true) continue;
    phase.failed += 1;
    const code = text(data.code) || "UNKNOWN";
    const reason = reasonOf(text(data.error));
    const key = `${code} ${reason}`;
    const failure = failures.get(key) ?? { code, reason, count: 0, at: step.t ?? 0 };
    failure.count += 1;
    failures.set(key, failure);
  }

  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  lines.push("", "## Time in each step", "", "| Step | Calls | Failed | Total s | Longest s |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const [name, p] of [...phases].sort((a, b) => b[1].ms - a[1].ms)) {
    lines.push(`| ${name} | ${p.calls} | ${p.failed} | ${seconds(p.ms)} | ${seconds(p.longest)} |`);
  }

  lines.push("", "## Failures by reason", "");
  if (!failures.size) lines.push("None.");
  else {
    const sorted = [...failures.values()].sort((a, b) => b.count - a.count || a.at - b.at);
    lines.push(
      "| Count | First at s | Code | Reason (numbers shown as N) |",
      "|---:|---:|---|---|",
    );
    for (const f of sorted.slice(0, MAX_FAILURE_ROWS)) {
      lines.push(`| ${f.count} | ${f.at} | ${f.code} | ${f.reason} |`);
    }
    if (sorted.length > MAX_FAILURE_ROWS) {
      lines.push("", `${sorted.length - MAX_FAILURE_ROWS} rarer reason(s) not shown.`);
    }
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2];
  if (!path) {
    console.error("Usage: smoke-report.ts path/to/fixture-events.jsonl");
    process.exit(1);
  }
  process.stdout.write(smokeReport(readFileSync(path, "utf8")));
}
