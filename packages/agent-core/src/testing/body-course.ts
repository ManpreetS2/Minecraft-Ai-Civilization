/**
 * The body test course: runs one station after another and reports on each. It decides when a station starts clean, when
 * its time is up and what is written down about it. What each station does is in body-course-stations.ts, and the real
 * server and body are in body-course-run.ts. Not used by production code.
 */
import type { Vec3 } from "@civ/shared";
import type { SkillContext } from "@civ/skills";

export type Attempt = { success: boolean; code?: string; error?: string; data?: unknown };

/** What a station may use. Positions are counted from the station's own origin; y 0 is where feet stand on its ground. */
export type StationTools = {
  /** The absolute cell for a position of this station. */
  at(dx: number, dy: number, dz: number): Vec3;
  /** Fill a box with a block. Fails the station when the server does not confirm it. */
  fill(from: [number, number, number], to: [number, number, number], block: string): Promise<void>;
  /** One console command; the match of its answer, or null. */
  command(line: string, confirmed: RegExp): Promise<RegExpMatchArray | null>;
  /** The same, but no confirmation fails the station. */
  must(line: string, confirmed: RegExp): Promise<RegExpMatchArray>;
  /** Give items and wait until the body holds them. */
  give(item: string, count: number): Promise<void>;
  /** Run body code as a citizen's action, watched for threats as in the demos. */
  act(label: string, action: (ctx: SkillContext) => Promise<Attempt>): Promise<Attempt>;
  /** What the demo does when the citizen's model chose this goal. */
  choose(goal: string, item?: string): Promise<Attempt>;
  /** Flee or eat when the body needs that first, as a citizen would before it goes on. */
  reflexes(): Promise<void>;
  /** The server's word on where the body is. */
  serverPosition(): Promise<Vec3>;
  /** The server's word on how many of an item the body holds. */
  serverCount(item: string): Promise<number>;
  serverBlockIs(cell: Vec3, block: string): Promise<boolean>;
  see(): BodyState;
  /**
   * Look after every movement tick of the body. A timer can miss ticks: on a busy computer several run in one go.
   * Returns how to stop.
   */
  eachTick(look: (now: BodyState) => void): () => void;
  /** Told of every block-break effect (world event 2001) the server sends this body. Returns how to stop. */
  onBreakEffect(tell: (cell: Vec3) => void): () => void;
  wait(ms: number): Promise<void>;
  until(ms: number, done: () => boolean): Promise<boolean>;
  respawns(): number;
  name: string;
  /** True once this station is over: its time is up, or the body died or was lost. */
  over(): boolean;
};

export type BodyState = {
  position?: Vec3;
  health: number;
  food: number;
  /** 0 to 20. */
  air: number;
  sprinting: boolean;
  timeOfDay: number;
};

export type Station = {
  name: string;
  what: string;
  limitMs: number;
  /** Where the body is put, facing +x. Default: the station's origin. */
  start?: [number, number, number];
  build?(tools: StationTools): Promise<void>;
  /** Returns a short note when passed, and throws the reason when not. */
  run(tools: StationTools): Promise<string>;
  /** The body is meant to die here once. */
  diesOnce?: boolean;
  /** Runs only when it is named: the whole course has no time left for it. */
  onlyByName?: boolean;
};

export type StationResult = {
  station: string;
  status: "passed" | "failed" | "not reached";
  ms: number;
  reason: string;
  evidence: string[];
};

/** The real server and body, or pretend ones in the tests. */
export type CourseHost = {
  /** A clean, connected, healthy body with empty hands on this station's waiting place. Throws why it could not. */
  prepare(station: Station, index: number): Promise<void>;
  /** The tools for one station. After `signal` they do nothing more. */
  tools(station: Station, index: number, signal: AbortSignal): StationTools;
  /** Put the body where the station starts. */
  place(station: Station, index: number): Promise<void>;
  /** Told of a death or a lost connection from now on. Returns how to stop listening. */
  onTrouble(tell: (trouble: { died: boolean; what: string }) => void): () => void;
  /** A new body for the same citizen: the old one may still be busy with an action that would not stop. */
  renew(): Promise<void>;
  /** Lines about the body here and now: position, air, health and terrain. */
  evidence(): string[];
  /** The `[diag ...]` lines and server warnings since the last call. */
  takeLines(): string[];
  /** Why no station can work any more, such as a server that stopped. */
  broken(): string | undefined;
  log(kind: string, data: unknown): void;
};

export type CourseOptions = {
  /** No station starts after this time, and one that runs is stopped. */
  deadline: number;
  /** How long an action gets to stop by itself after its station is over. */
  settleMs?: number;
  sampleMs?: number;
  onResult?(results: StationResult[]): void;
};

class StationOver extends Error {}
const say = (error: unknown) => (error instanceof Error ? error.message : String(error));
const PREPARE_LIMIT_MS = 45_000;

/** Reject when `ms` pass first. */
async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StationOver(what)), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every station gets its own result. None can stop the ones after it; only a dead server or the deadline can. */
export async function runCourse(
  host: CourseHost,
  stations: readonly Station[],
  options: CourseOptions,
): Promise<StationResult[]> {
  const results: StationResult[] = [];
  let stale = false;
  for (const [index, station] of stations.entries()) {
    const started = Date.now();
    const skip = (reason: string) =>
      results.push({
        station: station.name,
        status: "not reached",
        ms: Date.now() - started,
        reason,
        evidence: [],
      });
    const broken = host.broken();
    if (broken) skip(broken);
    else if (started >= options.deadline) skip("the course ran out of time");
    else {
      try {
        const limit = Math.min(PREPARE_LIMIT_MS, options.deadline - started);
        const ready = (async () => {
          if (stale) await host.renew();
          stale = false;
          await host.prepare(station, index);
        })();
        await within(limit, ready, "not ready in time");
      } catch (error) {
        stale = true;
        skip(`could not start clean: ${host.broken() ?? say(error)}`);
      }
      if (results.length === index) {
        const { result, hung } = await runStation(host, station, index, options);
        results.push(result);
        stale = hung;
      }
    }
    host.log("station", results.at(-1));
    options.onResult?.([...results]);
  }
  return results;
}

async function runStation(
  host: CourseHost,
  station: Station,
  index: number,
  options: CourseOptions,
): Promise<{ result: StationResult; hung: boolean }> {
  host.takeLines();
  const abort = new AbortController();
  let trouble: { died: boolean; what: string } | undefined;
  let deathsAllowed = station.diesOnce ? 1 : 0;
  let stop: (error: Error) => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => (stop = reject));
  stopped.catch(() => undefined);
  // What the body was like on the way: after a death it stands somewhere else, whole again.
  const trail: string[] = [];
  let last: string[] = [];
  const tools = host.tools(station, index, abort.signal);
  let lowestAir = 20;
  let lowestHealth = 20;
  const start = Date.now();
  const sample = () => {
    if (trouble) return;
    try {
      const { position: p, air, health } = tools.see();
      if (!p || health <= 0) return;
      lowestAir = Math.min(lowestAir, air);
      lowestHealth = Math.min(lowestHealth, health);
      const line = `at ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} air ${air} health ${health.toFixed(1)}`;
      if (!trail.at(-1)?.endsWith(line))
        trail.push(`${((Date.now() - start) / 1000).toFixed(0)}s ${line}`);
      last = host.evidence();
    } catch {
      // Between two bodies there is nothing to see.
    }
  };
  const unhook = host.onTrouble((happened) => {
    if (happened.died && deathsAllowed > 0) {
      deathsAllowed -= 1;
      return;
    }
    trouble ??= happened;
    stop(new StationOver(happened.what));
  });
  const sampler = setInterval(sample, options.sampleMs ?? 1_000);
  const limit = Math.min(station.limitMs, options.deadline - start);
  let status: StationResult["status"] = "passed";
  let reason: string;
  let work: Promise<string> | undefined;
  try {
    work = (async () => {
      await station.build?.(tools);
      if (abort.signal.aborted) return "";
      await host.place(station, index);
      sample();
      return station.run(tools);
    })();
    work.catch(() => undefined);
    const cut = limit < station.limitMs ? "the course ran out of time" : "still not done";
    reason = await within(
      limit,
      Promise.race([work, stopped]),
      `${cut} after ${Math.round(limit / 1000)} s`,
    );
  } catch (error) {
    status = "failed";
    reason = trouble?.what ?? host.broken() ?? say(error);
  }
  const ms = Date.now() - start;
  sample();
  clearInterval(sampler);
  unhook();
  abort.abort();
  const settled = await Promise.race([
    (work ?? Promise.resolve("")).then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), options.settleMs ?? 5_000)),
  ]);
  const lines = host.takeLines();
  // The long terrain lines must not crowd out how the body moved.
  const moves = lines.filter((line) => line.startsWith("[diag move]"));
  const shown = [
    ...moves.slice(0, 4),
    ...lines.filter((line) => !moves.includes(line)).slice(0, 4),
  ];
  const evidence =
    status === "passed"
      ? []
      : [
          `lowest air ${lowestAir}, lowest health ${lowestHealth.toFixed(1)}`,
          ...(trail.length > 8 ? [...trail.slice(0, 2), "...", ...trail.slice(-6)] : trail),
          ...last,
          ...shown,
          ...(lines.length > shown.length
            ? [`(${lines.length - shown.length} more lines in the log)`]
            : []),
          ...(settled ? [] : ["the action did not stop when told to; the body was replaced"]),
        ];
  const lostBody = trouble && !trouble.died;
  return {
    result: { station: station.name, status, ms, reason, evidence },
    hung: !settled || Boolean(lostBody),
  };
}

/** GitHub refuses a comment of more than 65,536 characters. */
const MAX_REPORT = 60_000;
/** A station that passed with less than a fifth of its time left could fail on a slower day. */
const CLOSE = 0.8;
const timeOf = ({ status, ms }: StationResult, limitMs: number) =>
  status === "not reached"
    ? "-"
    : `${(ms / 1000).toFixed(1)} of ${limitMs / 1000} s${status === "passed" && ms > limitMs * CLOSE ? ", **close**" : ""}`;
const cell = (text: string) => text.replaceAll("|", "/").replace(/\s+/g, " ").trim().slice(0, 200);

/** The page to post: one table, then what is known about each station that did not pass. */
export function courseReport(
  stations: readonly Station[],
  results: readonly StationResult[],
  facts: { commit: string; minutes: number; finished: boolean; note?: string },
): string {
  const count = (status: StationResult["status"]) =>
    results.filter((r) => r.status === status).length;
  const missing = stations.length - results.length;
  const waiting = facts.finished ? "the course ended before it" : "the course is still running";
  const rows = stations.map((station, i) => {
    const r = results[i];
    const [status, time, reason] = r
      ? [r.status, timeOf(r, station.limitMs), r.reason]
      : ["not reached", "-", waiting];
    return `| ${i + 1} | ${station.name} | ${station.what} | ${status === "passed" ? status : `**${status}**`} | ${time} | ${cell(reason)} |`;
  });
  const head = [
    "# Body test course",
    "",
    `${count("passed")} passed, ${count("failed")} failed, ${count("not reached") + missing} not reached. Commit ${facts.commit}, ${facts.minutes.toFixed(1)} minutes.`,
    ...(facts.note ? ["", cell(facts.note)] : []),
    "",
    "| # | Station | What | Result | Time of limit | Reason |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
  let page = head;
  let left = 0;
  for (const r of results) {
    if (r.status !== "failed") continue;
    const lines = r.evidence.map((line) => line.replaceAll("```", "'''").slice(0, 1_500));
    const part = `\n\n**${r.station}**: ${cell(r.reason)}\n\n\`\`\`text\n${lines.join("\n")}\n\`\`\``;
    if (page.length + part.length > MAX_REPORT) left += 1;
    else page += part;
  }
  if (left) page += `\n\nDetails of ${left} more failures did not fit; they are in the log.`;
  return `${page}\n`;
}
