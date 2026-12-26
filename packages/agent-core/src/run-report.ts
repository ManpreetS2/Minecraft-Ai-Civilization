import Database from "better-sqlite3";
import { BASIC_SHELTER_ID } from "@civ/minecraft-knowledge";
import { distance, type ConstructionState } from "@civ/shared";
import { HEARING_RADIUS_BLOCKS } from "./community-comms.js";
import { SAMPLE_INTERVAL_MS, type CitizenStart, type RunManifest } from "./run-record.js";

/** A plain-text report of the latest run. Read-only. Anything not measured is said to be so, never shown as zero. */

type Row = Record<string, unknown>;
type Segment = { id: number; from: string; to: string; ended: boolean; manifest: RunManifest };
type Event = { type: string; at: string; citizen: string; payload: Row };

const OPEN_END = "9999";

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const ms = (timestamp: string): number => Date.parse(timestamp);

function tally(values: Iterable<string>): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
}

const counted = (values: string[]): string =>
  values.length ? `${values.length} (${tally(values)})` : "none recorded";

function duration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const REPAIRS: Record<string, string> = {
  priority: "priority out of range",
  reason: "empty reason",
};

function usage(all: Row[], repairs: Row[]): string[] {
  const calls = all.filter((c) => !c.not_sent);
  const refused = all.length - calls.length;
  const known = calls.filter((c) => c.input_tokens !== null && c.output_tokens !== null);
  const priced = calls.filter((c) => c.estimated_cost_usd !== null);
  const sum = (rows: Row[], key: string) => rows.reduce((t, r) => t + Number(r[key] ?? 0), 0);
  const unknown = calls.length - known.length;
  const unpriced = calls.length - priced.length;
  const held = sum(calls, "unverified_hold_usd");
  // Only the provider that talks to this PC's own Ollama uses this name (local-ollama.ts).
  const local = calls.length > 0 && calls.every((c) => c.provider === "ollama-local");
  const ids = new Set(calls.map((c) => c.id));
  const repaired = repairs.filter((r) => ids.has(r.call_id));
  // A local request can also be dropped, when the run stops, before its connection opens.
  const notSent = all.every((c) => c.provider === "ollama-local")
    ? "Not sent (a local limit, or stopped first)"
    : "Refused before sending (local limits)";
  const nothing = refused ? "no call was sent" : "no model call was recorded";
  return [
    known.length
      ? `Tokens: ${sum(known, "input_tokens")} in, ${sum(known, "output_tokens")} out` +
        (unknown ? ` (${unknown} more call(s) reported no usage)` : "")
      : `Tokens: not measured (${calls.length ? "no call reported usage" : nothing})`,
    (local
      ? "Cost: $0 (a local model on this PC; nothing is billed)"
      : priced.length
        ? `Cost: $${sum(priced, "estimated_cost_usd").toFixed(6)} estimated from list prices` +
          (unpriced ? ` (${unpriced} call(s) had no price)` : "")
        : `Cost: not measured (${calls.length ? "no call had a price" : nothing})`) +
      (held ? `; plus $${held.toFixed(6)} held for calls whose billing is unknown` : ""),
    calls.length
      ? `Model calls: ${calls.length} (${tally(calls.map((c) => `${str(c.model)} ${c.ok ? "ok" : "failed"}`))})`
      : `Model calls: ${refused ? "none sent" : "none recorded"}`,
    ...(refused ? [`${notSent}: ${refused}`] : []),
    ...(repaired.length
      ? [
          `Replies repaired: ${new Set(repaired.map((r) => r.call_id)).size} of ${calls.length} ` +
            `(${tally(repaired.map((r) => REPAIRS[str(r.repair)] ?? str(r.repair)))})`,
        ]
      : []),
  ];
}

const CAUSE_FROM: Record<string, string> = {
  server: "the server's message",
  surroundings: "seen around the body",
};

/** Who started a task. The planner marks every provider answer "llm", including a fallback's. */
const startedBy = (event: Event): string => {
  const source = str(event.payload.source) || "unknown";
  return source === "llm" ? "decision (model or fallback)" : source;
};

/** One line for each death of one citizen, from what the game reported and its own task record. */
function deathLines(events: Event[], citizenId: string): string[] {
  const lines: string[] = [];
  let doing: Event | undefined;
  let ended: Event | undefined;
  for (const event of events) {
    // A new start of the program carries on no task.
    if (event.type === "SimulationStarted") doing = ended = undefined;
    if (event.citizen !== citizenId) continue;
    if (event.type === "TaskStarted") doing = event;
    if (event.type === "TaskCompleted" || event.type === "TaskFailed") {
      doing = undefined;
      ended = event;
    }
    if (event.type !== "CitizenDied" && event.type !== "CitizenBodyDied") continue;
    const p = event.payload;
    const number = (value: unknown) =>
      typeof value === "number" ? String(Math.round(value * 10) / 10) : "unknown";
    const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(1)} s`;
    const spot = p.position as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
    const at = [spot?.x, spot?.y, spot?.z];
    const cause = str(p.cause) || "unknown";
    const from = CAUSE_FROM[str(p.causeSource)];
    lines.push(
      `- ${event.at} at ${at.every((v) => typeof v === "number") ? at.map((v) => Math.floor(v as number)).join(" ") : "an unknown place"}: ` +
        [
          `cause ${cause}${from ? ` (${from}${str(p.messageNames) ? `, which names ${str(p.messageNames)}` : ""})` : ""}`,
          `last hit ${typeof p.lastHitMsAgo === "number" ? `by ${str(p.lastHitBy) || "unknown"}, ${seconds(p.lastHitMsAgo)} before` : "unknown"}`,
          `last health above zero ${number(p.healthBefore)}`,
          `food ${number(p.food)}`,
          doing
            ? `doing ${str(doing.payload.task)}, started ${seconds(ms(event.at) - ms(doing.at))} before by ${startedBy(doing)}`
            : `no task running${ended ? `, ${str(ended.payload.task)} ended ${seconds(ms(event.at) - ms(ended.at))} before` : ""}`,
        ].join("; "),
    );
    doing = undefined;
  }
  return lines;
}

/** One line for each time the body left the citizen's action to get away from lava or fire. */
function reflexLine({ at, payload }: Event): string {
  const health = [payload.healthBefore, payload.healthAfter].map((v) =>
    typeof v === "number" ? String(Math.round(v * 10) / 10) : "unknown",
  );
  return `- ${at} ${str(payload.summary)}; result: ${str(payload.result) || "unknown"}; health ${health.join(" to ")}; ${(Number(payload.durationMs) / 1000).toFixed(1)} s`;
}

/** Actions that change nothing in the world: looking, talking, bookkeeping, or nothing attempted. */
const NOT_PHYSICAL = new Set([
  "observeNearby",
  "communicate",
  "claimHome",
  "deferCapability",
  "blocked",
]);

function ticks(samples: Map<number, Row[]>): string {
  let gameTicks = 0;
  let wall = 0;
  let lowest = Number.POSITIVE_INFINITY;
  for (const rows of samples.values()) {
    const read = rows.filter((r) => r.game_age !== null);
    for (let i = 1; i < read.length; i += 1) {
      const elapsed = ms(str(read[i]!.timestamp)) - ms(str(read[i - 1]!.timestamp));
      const advanced = Number(read[i]!.game_age) - Number(read[i - 1]!.game_age);
      // A world age that goes backwards is a different world or a stale reading, not a tick rate.
      if (elapsed <= 0 || advanced < 0) continue;
      gameTicks += advanced;
      wall += elapsed;
      // Very short intervals are dominated by the server's once-a-second clock packet.
      if (elapsed >= SAMPLE_INTERVAL_MS / 2) lowest = Math.min(lowest, (advanced * 1000) / elapsed);
    }
  }
  if (wall === 0) return "Ticks/TPS: not measured (fewer than two world-age samples)";
  const low = Number.isFinite(lowest) ? `, lowest sampled ${lowest.toFixed(1)} TPS` : "";
  return `Ticks/TPS: ${gameTicks} game ticks over ${duration(wall)}, mean ${((gameTicks * 1000) / wall).toFixed(1)} TPS${low}`;
}

/** The group a citizen was in at a moment of the run, or was in last if it had left. */
type GroupAt = (citizen: string, at: string) => string | undefined;

function groupsOverTime(segments: Segment[], events: Event[]): { groupAt: GroupAt; all: string[] } {
  const known = [
    ...segments.flatMap((s) =>
      s.manifest.citizens.map((c) => ({ citizen: c.id, at: s.from, group: c.community ?? "" })),
    ),
    ...events
      .filter((e) => e.type === "CommunityJoined")
      .map((e) => ({ citizen: e.citizen, at: e.at, group: str(e.payload.communityId) })),
  ]
    .filter((entry) => entry.group)
    .sort((a, b) => ms(a.at) - ms(b.at));
  return {
    groupAt: (citizen, at) =>
      known.filter((entry) => entry.citizen === citizen && ms(entry.at) <= ms(at)).at(-1)?.group,
    all: [...new Set(known.map((entry) => entry.group))],
  };
}

function contact(
  events: Event[],
  distances: Row[],
  { groupAt, all }: ReturnType<typeof groupsOverTime>,
): string[] {
  if (all.length < 2) {
    return ["Cross-community contact: not measured (fewer than two communities recorded)"];
  }
  const cross = events.filter((e) => {
    if (e.type !== "ConversationOccurred") return false;
    const speaker = groupAt(e.citizen, e.at);
    if (!speaker) return false;
    const listeners = Array.isArray(e.payload.listenerIds) ? e.payload.listenerIds : [];
    const audience = (e.payload.visibility as Row | undefined)?.audience as Row | undefined;
    return [
      ...listeners.map((id) => groupAt(str(id), e.at)),
      str(audience?.communityId) || undefined,
    ].some((other) => other !== undefined && other !== speaker);
  });
  const between = distances.filter((d) => {
    const a = groupAt(str(d.citizen_a), str(d.timestamp));
    const b = groupAt(str(d.citizen_b), str(d.timestamp));
    return a !== undefined && b !== undefined && a !== b;
  });
  const gifts = events.filter((e) => {
    if (e.type !== "ItemTransferCompleted" || !e.payload.gift) return false;
    const giver = groupAt(e.citizen, e.at);
    const receiver = groupAt(str(e.payload.receiver), e.at);
    return giver !== undefined && receiver !== undefined && giver !== receiver;
  });
  const left = events.some(
    (e) => e.type === "ActionCompleted" && e.payload.action === "leaveCommunity",
  );
  const lines = [
    `Cross-community conversations: ${cross.length || "none observed"}`,
    `Cross-community gifts: ${gifts.length ? `${gifts.length} (${gifts.map((e) => str(e.payload.summary)).join("; ")})` : "none observed"}`,
    ...(left
      ? ["(a citizen that left its community still counts here with it, until it joins another)"]
      : []),
  ];
  if (!between.length) {
    lines.push("Distance between communities: not measured (no position samples)");
    return lines;
  }
  const closest = between.reduce((low, d) => Math.min(low, Number(d.distance)), Infinity);
  const near = new Set(
    between.filter((d) => Number(d.distance) <= HEARING_RADIUS_BLOCKS).map((d) => str(d.timestamp)),
  );
  const sampled = new Set(between.map((d) => str(d.timestamp))).size;
  lines.push(
    `Distance between communities: closest sampled distance ${closest.toFixed(1)} blocks; ` +
      (near.size
        ? `within hearing (${HEARING_RADIUS_BLOCKS} blocks) in ${near.size} of ${sampled} samples`
        : `within hearing (${HEARING_RADIUS_BLOCKS} blocks): none observed in ${sampled} samples`),
    `(sampled every ${SAMPLE_INTERVAL_MS / 1000} s, so a brief approach between samples can be missed)`,
  );
  return lines;
}

const partial = (placed: unknown, total: unknown): string =>
  `partial (${Number(placed)} of ${Number(total)} planned blocks in place when last checked)`;

/**
 * Each group's starter shelter as last recorded; "complete" was verified in the world then. `owners` maps the scope a
 * shelter is recorded under to the name shown for it.
 */
function shelters(
  db: Database.Database,
  owners: Map<string, string>,
  table = "citizen_construction_projects",
): string[] {
  const rows = hasTable(db, table)
    ? (db.prepare(`SELECT community_id, project_json FROM ${table}`).all() as Row[])
    : [];
  return [...owners].map(([community, name]) => {
    const projects = rows
      .filter((r) => r.community_id === community)
      .map((r) => JSON.parse(str(r.project_json)) as Row)
      .filter((p) => p.blueprintId === BASIC_SHELTER_ID);
    const done = projects.filter((p) => p.status === "COMPLETED").length;
    if (done) return `${name}: complete (${done})`;
    const most = projects.sort((a, b) => Number(b.placed) - Number(a.placed))[0];
    return Number(most?.placed) > 0
      ? `${name}: ${partial(most!.placed, most!.total)}`
      : `${name}: none`;
  });
}

/** Shelters that members built for their group. No line where nobody started one. */
function groupShelters(db: Database.Database, groups: string[]): string[] {
  const owners = new Map(groups.map((id) => [id, `${id}, built for the community`]));
  return shelters(db, owners, "community_building_projects").filter(
    (line) => !line.endsWith(": none"),
  );
}

/**
 * The shelters of a run without groups. A citizen's own record is used where there is one; otherwise the build is in
 * the one settlement row, which does not say who built it.
 */
function sheltersWithoutGroups(
  db: Database.Database,
  citizens: ReadonlyArray<{ id: string; name: string }>,
): string[] {
  // The scope physicalScopeOf gives a citizen that is in no community.
  const owners = new Map(citizens.map((c) => [`unaffiliated:${c.id}`, c.name]));
  const own = shelters(db, owners);
  if (own.some((line) => !line.endsWith(": none"))) return own;
  const row = db
    .prepare(
      `SELECT shelter_complete, construction_json FROM settlement WHERE id = 'settlement_first'`,
    )
    .get() as Row | undefined;
  const build = row?.construction_json
    ? (JSON.parse(str(row.construction_json)) as ConstructionState)
    : undefined;
  const name = citizens.length === 1 ? citizens[0]!.name : "All citizens together";
  if (row?.shelter_complete) return [`${name}: complete (1)`];
  return build && build.placedBlocks > 0
    ? [`${name}: ${partial(build.placedBlocks, build.totalBlocks)}`]
    : [`${name}: none`];
}

const hasTable = (db: Database.Database, name: string): boolean =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
  undefined;

/** How each citizen stood before the first decision of the run's first full start. */
function starts(db: Database.Database, segments: Segment[]): string[] {
  const query = hasTable(db, "citizen_starts")
    ? db.prepare(`SELECT citizen_id, state FROM citizen_starts WHERE segment_id = ?`)
    : undefined;
  const read = segments.map((s) => ({
    rows: (query?.all(s.id) ?? []) as Row[],
    citizens: s.manifest.citizens,
  }));
  // The groups of that same start: by a later one, citizens may have left or changed theirs.
  const { rows, citizens } = read.find((r) => r.rows.length) ?? { rows: [], citizens: [] };
  const states = new Map(
    rows.map((r) => [str(r.citizen_id), JSON.parse(str(r.state)) as CitizenStart]),
  );
  if (!states.size) return ["not measured"];

  const lines = citizens.map(({ id, name }) => {
    const s = states.get(id);
    if (!s) return `${name}: not measured`;
    const at = s.position
      ? `at ${[s.position.x, s.position.y, s.position.z].map(Math.floor).join(",")}`
      : "position unknown";
    const carrying = !s.carrying
      ? "inventory unknown"
      : s.carrying.length
        ? `NOT EMPTY, carrying ${s.carrying.map((i) => `${i.name} x${i.count}`).join(", ")}`
        : "empty inventory";
    return (
      `${name}: ${at}, ${s.biome ?? "unknown biome"} (${s.dimension ?? "unknown dimension"}); ` +
      `${s.gameMode ?? "unknown game mode"}, health ${s.health ?? "unknown"}, food ${s.food ?? "unknown"}; ${carrying}`
    );
  });
  const [first] = states.values();
  lines.push(
    `World: difficulty ${first!.difficulty ?? "unknown"}, time of day ${first!.timeOfDay ?? "unknown"}`,
  );
  const apart = citizens.flatMap((a, index) =>
    citizens.slice(index + 1).flatMap((b) => {
      const [from, to] = [states.get(a.id), states.get(b.id)];
      if (!a.community || !b.community || a.community === b.community) return [];
      if (!from?.position || !to?.position || from.dimension !== to.dimension) return [];
      return [distance(from.position, to.position)];
    }),
  );
  lines.push(
    apart.length
      ? `Between communities: ${Math.min(...apart).toFixed(0)} blocks in a straight line, closest pair`
      : "Between communities: not measured",
  );
  return lines;
}

export function runReport(databasePath: string): string {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return report(db);
  } finally {
    db.close();
  }
}

function report(db: Database.Database): string {
  const hasRuns = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_segments'`)
    .get();
  const all = hasRuns ? (db.prepare(`SELECT * FROM run_segments ORDER BY id`).all() as Row[]) : [];
  const latest = all.at(-1);
  if (!latest) return "No run has been recorded in this database.\n";

  const segments: Segment[] = all.flatMap((row, index) =>
    row.run_id === latest.run_id
      ? [
          {
            id: Number(row.id),
            from: str(row.started_at),
            to: str(row.ended_at) || str(all[index + 1]?.started_at) || OPEN_END,
            ended: Boolean(row.ended_at),
            manifest: JSON.parse(str(row.manifest)) as RunManifest,
          },
        ]
      : [],
  );
  const manifest = segments.at(-1)!.manifest;

  const inRun = (): Row[] => {
    const query = db.prepare(
      `SELECT * FROM events WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp, rowid`,
    );
    return segments.flatMap((s) => query.all(s.from, s.to) as Row[]);
  };
  const ofSegments = (table: "model_calls" | "decisions" | "tick_samples" | "distance_samples") => {
    const query = db.prepare(`SELECT * FROM ${table} WHERE segment_id = ? ORDER BY timestamp`);
    return new Map(segments.map((s) => [s.id, query.all(s.id) as Row[]]));
  };

  const events: Event[] = inRun().map((row) => ({
    type: str(row.type),
    at: str(row.timestamp),
    citizen: str(row.citizen_id),
    payload: JSON.parse(str(row.payload)) as Row,
  }));
  const decisions = [...ofSegments("decisions").values()].flat();
  const calls = [...ofSegments("model_calls").values()].flat();
  const repairs = hasTable(db, "reply_repairs")
    ? (db.prepare(`SELECT call_id, repair FROM reply_repairs`).all() as Row[])
    : [];
  const samples = ofSegments("tick_samples");
  const distances = [...ofSegments("distance_samples").values()].flat();

  // A run that was never stopped cleanly lasted at least until its last record.
  let total = 0;
  for (const s of segments) {
    const end = s.ended ? s.to : str(samples.get(s.id)?.at(-1)?.timestamp) || s.from;
    total += Math.max(0, ms(end) - ms(s.from));
  }
  const unclean = segments.filter((s) => !s.ended).length;

  // Every group of the run, also one that everybody had left by the last start: its shelter still stands.
  const groups = segments.flatMap((s) => s.manifest.citizens.flatMap((c) => c.community ?? []));
  const names = new Map(manifest.citizens.map((c) => [c.id, c.name]));

  const notes = hasTable(db, "operator_notes")
    ? (db
        .prepare(`SELECT timestamp, note FROM operator_notes WHERE run_id = ? ORDER BY timestamp`)
        .all(latest.run_id) as Row[])
    : [];
  const restarts = segments.length - 1;
  const directives = events.filter((e) => e.type === "HumanDirectiveIssued");
  const lines = [
    `# Run ${manifest.runId}`,
    "",
    `Started: ${segments[0]!.from}`,
    `Duration: ${duration(total)}${unclean ? ` (at least: ${unclean} start(s) have no clean stop recorded)` : ""}`,
    `Code: ${manifest.gitSha}` +
      (manifest.gitDirty === null
        ? " (uncommitted changes: unknown)"
        : manifest.gitDirty
          ? " with uncommitted changes"
          : ""),
    `World seed (operator-supplied): ${manifest.worldSeed ?? "not supplied"}`,
    ticks(samples),
    ...usage(calls, repairs),
    "",
    "## Start conditions",
    ...starts(db, segments),
    "",
    "## Interventions",
    `Human directives: ${directives.length}`,
    `Restarts: ${restarts}` +
      (manifest.runIdFromOperator ? "" : " (SIM_RUN_ID not set, so a restart starts a new run)"),
    `Operator notes: ${notes.length || "none written"}`,
    ...notes.map((n) => `- ${str(n.timestamp)} ${str(n.note)}`),
    "Server console commands, teleports and in-game human help: not measured; only the notes above",
    "",
    "## Contact between communities",
    ...contact(events, distances, groupsOverTime(segments, events)),
    "",
    "## Shelters",
    ...(groups.length
      ? [
          ...shelters(db, new Map([...new Set(groups)].sort().map((id) => [id, id]))),
          ...groupShelters(db, [...new Set(groups)].sort()),
        ]
      : sheltersWithoutGroups(db, manifest.citizens)),
  ];

  for (const citizen of manifest.citizens) {
    const mine = events.filter((e) => e.citizen === citizen.id);
    const made = decisions.filter((d) => d.citizen_id === citizen.id);
    const answered = (by: string) => made.filter((d) => d.answered_by === by);
    const goals = (by: string) => answered(by).map((d) => str(d.goal) || "no goal");
    const acted = mine.filter(
      (e) =>
        (e.type === "ActionCompleted" || e.type === "ActionFailed") &&
        typeof e.payload.action === "string",
    );
    const actions = (type: string) =>
      acted.filter((e) => e.type === type && !NOT_PHYSICAL.has(str(e.payload.action)));
    const others = acted.map((e) => str(e.payload.action)).filter((a) => NOT_PHYSICAL.has(a));
    // Numbers differ between two failures of one kind. An HTTP status is a kind of its own.
    const skipped = mine
      .filter((e) => e.type === "LLMSkipped")
      .map((e) => str(e.payload.error).replace(/(?<!HTTP |[\w/.:])\d[\d.,]*/g, "#") || "unknown");
    const deaths = mine.filter((e) => e.type === "CitizenDied" || e.type === "CitizenBodyDied");
    const reflexes = mine.filter((e) => e.type === "BodyReflex");
    const spoke = mine.filter((e) => e.type === "ConversationOccurred");
    // Lines with cause joint_work are written by the runtime, not chosen by the citizen.
    const chosen = spoke.filter((e) => e.payload.cause !== "joint_work");
    const scripted = spoke.length - chosen.length;
    const heardBy = chosen.flatMap((e) =>
      Array.isArray(e.payload.listenerIds) ? e.payload.listenerIds.map(str) : [],
    );
    lines.push(
      "",
      `## ${citizen.name}${citizen.community ? ` (${citizen.community})` : ""}`,
      `Model: ${citizen.provider} ${citizen.model}, ${citizen.authentication}`,
      `Decisions by the model: ${goals("model").length ? counted(goals("model")) : "none recorded"}` +
        (answered("none").length ? `; ${answered("none").length} request(s) brought none` : ""),
      ...(skipped.length ? [`Why there was no decision: ${counted(skipped)}`] : []),
      ...(goals("not_model").length
        ? [
            `Answers from a fallback or heuristic, not a model: ${counted(goals("not_model"))}; any calls the fallback made are not measured`,
          ]
        : []),
      `Tasks started, by who chose them: ${counted(
        mine.filter((e) => e.type === "TaskStarted").map(startedBy),
      )}`,
      `Physical actions succeeded: ${counted(actions("ActionCompleted").map((e) => str(e.payload.action)))}`,
      `Physical actions failed, by code: ${counted(actions("ActionFailed").map((e) => str(e.payload.code) || "UNKNOWN"))}`,
      ...(others.length ? [`Not physical, left out above: ${tally(others)}`] : []),
      `Deaths: ${deaths.length ? `${deaths.length} (${tally(deaths.map((e) => str(e.payload.cause) || "cause unknown"))})` : "none observed"}`,
      ...deathLines(events, citizen.id),
      `Reflexes from lava or fire, not chosen: ${reflexes.length || "none observed"}`,
      ...reflexes.map(reflexLine),
      `Conversations started: ${
        chosen.length
          ? `${chosen.length}${heardBy.length ? `; heard by ${tally(heardBy.map((id) => names.get(id) ?? id))}` : ""}`
          : "none observed"
      }` + (scripted ? ` (plus ${scripted} runtime-written line(s), not counted)` : ""),
      ...usage(
        calls.filter((c) => c.citizen_id === citizen.id),
        repairs,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}
