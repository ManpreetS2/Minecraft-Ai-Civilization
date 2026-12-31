import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import type { CloudDecisionRecord, PromptObserver } from "@civ/cognition";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import { distance, workspaceRoot, type AppConfig, type CitizenRecord } from "@civ/shared";
import { seedCommunitiesOnce } from "./community-config.js";
import type { CivilizationStore } from "./store.js";

/**
 * Observer records for one run: the manifest, every model call, and tick and distance samples. This is scientific
 * bookkeeping. It emits no events and nothing in it is ever read back into a citizen's prompt or memory.
 */

export const SAMPLE_INTERVAL_MS = 10_000;
const STATUS_INTERVAL_MS = 30_000;

export type ModelDescription = { provider: string; model: string; authentication: string };

export type ModelCallSource = {
  onModelCall?(listener: (record: CloudDecisionRecord) => void): () => void;
  onPrompt?(observer: PromptObserver): () => void;
  describe?(citizenId: string): ModelDescription;
};

export type ObservedCitizen = { record: CitizenRecord; body: MinecraftBody };

export type RunManifest = {
  runId: string;
  /** True when the operator set SIM_RUN_ID, so a restart continues the same run. */
  runIdFromOperator: boolean;
  startedAt: string;
  gitSha: string;
  gitDirty: boolean | null;
  worldSeed: string | null;
  config: Record<string, unknown>;
  citizens: Array<{ id: string; name: string; community: string | null } & ModelDescription>;
};

/** One citizen as it stood before anyone's first decision. Null is "could not be read", never "none". */
export type CitizenStart = {
  position: { x: number; y: number; z: number } | null;
  dimension: string | null;
  biome: string | null;
  health: number | null;
  food: number | null;
  /** The pack plus what is worn. */
  carrying: Array<{ name: string; count: number }> | null;
  gameMode: string | null;
  difficulty: string | null;
  timeOfDay: number | null;
};

/** An allowlist, so a setting added later (perhaps a secret) stays out until someone adds it here. */
const RECORDED_SETTINGS = [
  "MINECRAFT_HOST",
  "MINECRAFT_PORT",
  "MINECRAFT_VERSION",
  "MINECRAFT_AUTH_MODE",
  "SIM_CITIZEN_COUNT",
  "SIM_TICK_MS",
  "SIM_PERMADEATH_ENABLED",
  "SIM_ASSIGN_WORK_ROLES",
  "SIM_GROUP_BUILDINGS",
  "HUMAN_DIRECTIVES_ENABLED",
  "LLM_PROVIDER",
  "LLM_ENABLED",
  "LLM_COOLDOWN_MS",
  "CLOUD_LLM_ENABLED",
  "OPENAI_MODEL",
  "OPENAI_BASE_URL",
  "CLOUD_TIMEOUT_MS",
  "CLOUD_MAX_INPUT_TOKENS",
  "CLOUD_MAX_OUTPUT_TOKENS",
  "CLOUD_MAX_CONCURRENCY",
  "CLOUD_MAX_REQUESTS_PER_RUN",
  "CLOUD_SPEND_ALLOWANCE_USD",
  "CLOUD_MAX_RETRIES",
  "CLOUD_FALLBACK_PROVIDER",
  "OLLAMA_HOST",
  "OLLAMA_MODEL",
  "OLLAMA_ROUTINE_MODEL",
  "DEMO_PROFILE",
  "DEMO_PERSONALITY_SEED",
  "DEMO_RUN_MINUTES",
  "DEMO_BULLETIN_TARGET_TOKENS",
] as const satisfies ReadonlyArray<keyof AppConfig>;

function redactedSettings(config: AppConfig): Record<string, unknown> {
  return Object.fromEntries(
    RECORDED_SETTINGS.map((key) => {
      const value = config[key];
      if (key !== "OPENAI_BASE_URL" && key !== "OLLAMA_HOST") return [key, value];
      // A URL can carry a password or token; only where it points is recorded.
      try {
        return [key, new URL(String(value)).origin];
      } catch {
        return [key, "unreadable"];
      }
    }),
  );
}

/** All that git needs on Windows and a Mac. An allowlist, so that no API key in the environment reaches a child process. */
const GIT_ENV = [
  "PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "TMPDIR",
  "DEVELOPER_DIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "PROGRAMDATA",
  "TEMP",
  "TMP",
];

function git(args: string[]): string | undefined {
  try {
    // Without fsmonitor, git leaves no background process behind.
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: workspaceRoot(),
      env: Object.fromEntries(GIT_ENV.map((name) => [name, process.env[name]])),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

function defaultModel(config: AppConfig): ModelDescription {
  if (config.LLM_ENABLED && config.LLM_PROVIDER === "openai" && config.CLOUD_LLM_ENABLED) {
    return {
      provider: "openai",
      model: config.OPENAI_MODEL,
      authentication: "api-key from env OPENAI_API_KEY",
    };
  }
  if (config.LLM_ENABLED && config.LLM_PROVIDER === "ollama") {
    return {
      provider: "ollama",
      model: config.OLLAMA_ROUTINE_MODEL,
      authentication: "none (local)",
    };
  }
  return { provider: "heuristic", model: "none", authentication: "none" };
}

export function ensureRunTables(store: CivilizationStore): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS run_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      manifest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_calls (
      id TEXT PRIMARY KEY,
      segment_id INTEGER NOT NULL,
      citizen_id TEXT,
      timestamp TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      ok INTEGER NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      estimated_cost_usd REAL,
      unverified_hold_usd REAL,
      latency_ms INTEGER,
      not_sent INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reply_repairs (
      call_id TEXT NOT NULL,
      repair TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS decisions (
      segment_id INTEGER NOT NULL,
      citizen_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      goal TEXT,
      answered_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tick_samples (
      segment_id INTEGER NOT NULL,
      timestamp TEXT NOT NULL,
      game_age INTEGER
    );
    CREATE TABLE IF NOT EXISTS distance_samples (
      segment_id INTEGER NOT NULL,
      timestamp TEXT NOT NULL,
      citizen_a TEXT NOT NULL,
      citizen_b TEXT NOT NULL,
      distance REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS citizen_starts (
      segment_id INTEGER NOT NULL,
      citizen_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operator_notes (
      run_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      note TEXT NOT NULL
    );
  `);
}

/** By the list this server sent: Mineflayer's own block data leaves the name out for a biome from it. */
function biomeAt(body: MinecraftBody): string | null {
  const bot = body.getBot();
  const at = bot?.entity?.position;
  if (!at) return null;
  const known = bot.blockAt(at)?.biome?.name;
  if (known) return known;
  const { biomes, biomesByName } = (bot.registry ?? {}) as {
    biomes?: Record<number, unknown>;
    biomesByName?: Record<string, unknown>;
  };
  const here = biomes?.[Number(bot.world?.getBiome?.(at))];
  if (!here) return null;
  const name = Object.entries(biomesByName ?? {}).find(([, biome]) => biome === here)?.[0];
  return name?.replace(/^minecraft:/, "") ?? null;
}

function citizenStart(body: MinecraftBody): CitizenStart {
  const bot = body.getBot();
  const at = bot?.entity?.position;
  return {
    position: at ? { x: at.x, y: at.y, z: at.z } : null,
    dimension: bot?.game?.dimension ?? null,
    biome: biomeAt(body),
    health: bot?.health ?? null,
    food: bot?.food ?? null,
    carrying: bot?.inventory ? body.carried() : null,
    gameMode: bot?.game?.gameMode ?? null,
    difficulty: bot?.game?.difficulty ?? null,
    timeOfDay: bot?.time?.timeOfDay ?? null,
  };
}

/**
 * Adds what the operator says they did to the latest run in this database, which may still be going. For the report
 * only: like everything here, no citizen ever sees it. Returns the run's id.
 */
export function addOperatorNote(databasePath: string, note: string): string {
  const text = note.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("the note is empty");
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    const run = db.prepare(`SELECT run_id FROM run_segments ORDER BY id DESC LIMIT 1`).get() as
      { run_id: string } | undefined;
    if (!run) throw new Error("no run has been recorded in this database");
    db.prepare(`INSERT INTO operator_notes VALUES (?, ?, ?)`).run(
      run.run_id,
      new Date().toISOString(),
      text,
    );
    return run.run_id;
  } finally {
    db.close();
  }
}

export class RunRecorder {
  private segment?: number;
  private live: () => Iterable<ObservedCitizen> = () => [];
  private names = new Map<string, string>();
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private unsubscribe?: () => void;
  private unsubscribePrompts?: () => void;
  /** The last request sent for each citizen's open decision. */
  private readonly requests = new Map<string, string>();
  /** Model calls made during each citizen's decision that is still open. */
  private readonly open = new Map<string, CloudDecisionRecord[]>();

  constructor(
    private readonly store: CivilizationStore,
    private readonly config: AppConfig,
    private readonly models?: ModelCallSource,
  ) {}

  /** Writes the manifest and starts sampling and status lines. */
  begin(
    citizens: ReadonlyArray<{ id: string; name: string }>,
    live: () => Iterable<ObservedCitizen>,
  ): void {
    this.stopTimers();
    this.live = live;
    this.names = new Map(citizens.map((c) => [c.name, c.id]));
    this.write("run manifest", () => {
      ensureRunTables(this.store);
      seedCommunitiesOnce(this.store, this.config);
      const manifest = this.manifest(citizens);
      this.segment = Number(
        this.store.db
          .prepare(`INSERT INTO run_segments (run_id, started_at, manifest) VALUES (?, ?, ?)`)
          .run(manifest.runId, manifest.startedAt, JSON.stringify(manifest)).lastInsertRowid,
      );
      console.log(`[run] ${manifest.runId} at ${manifest.gitSha}`);
    });
    this.unsubscribe ??= this.models?.onModelCall?.((call) => this.modelCall(call));
    this.unsubscribePrompts ??= this.models?.onPrompt?.(this.prompts);
    this.timers = [
      setInterval(() => this.sample(), SAMPLE_INTERVAL_MS),
      setInterval(() => this.logStatus(), STATUS_INTERVAL_MS),
    ];
    for (const timer of this.timers) timer.unref?.();
  }

  /** Call once the citizens are in the world and before any of them acts. */
  recordStart(): void {
    if (this.segment === undefined) return;
    const timestamp = new Date().toISOString();
    for (const { record, body } of this.present()) {
      this.write(`start of ${record.name}`, () => {
        this.store.db
          .prepare(`INSERT INTO citizen_starts VALUES (?, ?, ?, ?)`)
          .run(this.segment, record.id, timestamp, JSON.stringify(citizenStart(body)));
      });
    }
  }

  private manifest(citizens: ReadonlyArray<{ id: string; name: string }>): RunManifest {
    const directory = this.store.getCommunityDirectory();
    const status = git(["status", "--porcelain"]);
    const startedAt = new Date().toISOString();
    return {
      runId: this.config.SIM_RUN_ID || `run-${startedAt.replace(/[:.]/g, "-")}`,
      runIdFromOperator: Boolean(this.config.SIM_RUN_ID),
      startedAt,
      gitSha: git(["rev-parse", "HEAD"]) ?? "unknown",
      gitDirty: status === undefined ? null : status !== "",
      worldSeed: this.config.WORLD_SEED?.trim() || null,
      config: redactedSettings(this.config),
      citizens: citizens.map(({ id, name }) => {
        let model = defaultModel(this.config);
        if (this.models?.describe) {
          try {
            model = this.models.describe(id);
          } catch {
            model = { provider: "unassigned", model: "none", authentication: "none" };
          }
        }
        return { id, name, community: directory.communityOf(id) ?? null, ...model };
      }),
    };
  }

  /** Saves the words of each request in llm_calls. Read by the owner only. */
  readonly prompts: PromptObserver = {
    sending: ({ id, citizenId, citizenName, system, user }) => {
      const citizen = citizenId ?? this.names.get(citizenName);
      if (citizen) this.requests.set(citizen, id);
      this.write("prompt", () => this.store.logLlmPrompt({ id, citizenId: citizen, system, user }));
    },
    notSent: ({ id, citizenId, citizenName }) => {
      const citizen = citizenId ?? this.names.get(citizenName);
      if (citizen) this.requests.delete(citizen);
      this.write("unsent prompt", () => this.store.removeLlmPrompt(id));
    },
  };

  /** The llm_calls row holding this decision's prompt, or undefined when nothing was sent. */
  lastRequest(citizenId: string): string | undefined {
    return this.requests.get(citizenId);
  }

  decisionStarted(citizenId: string): void {
    this.requests.delete(citizenId);
    this.open.set(citizenId, []);
  }

  /** `goal` is the answer, or undefined when there was none. A model answered only if one of its calls succeeded. */
  decisionEnded(citizenId: string, goal?: string): void {
    const calls = this.open.get(citizenId) ?? [];
    this.open.delete(citizenId);
    if (this.segment === undefined) return;
    let answeredBy = "none";
    if (goal !== undefined) answeredBy = calls.some((c) => c.ok) ? "model" : "not_model";
    else if (calls.length && calls.every((c) => c.notSent)) answeredBy = "refused";
    this.write("decision", () => {
      this.store.db
        .prepare(`INSERT INTO decisions VALUES (?, ?, ?, ?, ?)`)
        .run(this.segment, citizenId, new Date().toISOString(), goal ?? null, answeredBy);
    });
  }

  modelCall(call: CloudDecisionRecord): void {
    if (this.segment === undefined) return;
    const citizenId = call.citizenId ?? this.names.get(call.citizenName);
    if (citizenId) this.open.get(citizenId)?.push(call);
    this.write("model call", () => {
      this.store.db
        .prepare(`INSERT INTO model_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          call.id,
          this.segment,
          citizenId ?? null,
          call.completedAt ?? call.startedAt,
          call.provider,
          call.model,
          call.ok ? 1 : 0,
          call.inputTokens ?? null,
          call.outputTokens ?? null,
          call.estimatedCostUsd ?? null,
          call.unverifiedHoldUsd ?? null,
          call.latencyMs ?? null,
          call.notSent ? 1 : 0,
        );
      for (const repair of call.repairs ?? [])
        this.store.db.prepare(`INSERT INTO reply_repairs VALUES (?, ?)`).run(call.id, repair);
    });
  }

  /** One sample of the server's world age (for TPS) and of the distance between each pair of bodies. */
  sample(): void {
    if (this.segment === undefined) return;
    this.write("sample", () => {
      const timestamp = new Date().toISOString();
      const present = this.present();
      // The world age is one server-wide clock; the freshest reading any body holds is the best one.
      const ages = present
        .map((c) => c.body.getBot()?.time?.age)
        .filter((age): age is number => typeof age === "number" && Number.isFinite(age));
      this.store.db
        .prepare(`INSERT INTO tick_samples VALUES (?, ?, ?)`)
        .run(this.segment, timestamp, ages.length ? Math.max(...ages) : null);
      const insert = this.store.db.prepare(`INSERT INTO distance_samples VALUES (?, ?, ?, ?, ?)`);
      for (const [index, a] of present.entries()) {
        for (const b of present.slice(index + 1)) {
          const from = a.body.position();
          const to = b.body.position();
          if (!from || !to) continue;
          // Coordinates in different dimensions cannot be compared.
          if (a.body.getBot()?.game?.dimension !== b.body.getBot()?.game?.dimension) continue;
          insert.run(this.segment, timestamp, a.record.id, b.record.id, distance(from, to));
        }
      }
    });
  }

  private present(): ObservedCitizen[] {
    return [...this.live()].filter((c) => c.body.connected && !c.body.isDeceased());
  }

  logStatus(): void {
    for (const citizen of this.live()) {
      try {
        console.log(statusLine(citizen));
      } catch (error) {
        console.error(`[status] ${citizen.record.name}: ${String(error)}`);
      }
    }
  }

  /** Takes a last sample while the bodies are still connected, then stops the timers. */
  stopSampling(): void {
    if (this.timers.length === 0) return;
    this.stopTimers();
    this.sample();
  }

  end(): void {
    this.stopTimers();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribePrompts?.();
    this.unsubscribePrompts = undefined;
    const segment = this.segment;
    if (segment === undefined) return;
    this.write("run end", () => {
      this.store.db
        .prepare(`UPDATE run_segments SET ended_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), segment);
    });
    this.segment = undefined;
  }

  private stopTimers(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  /** Bookkeeping must never stop a run, so a failed write is reported and dropped. */
  private write(label: string, write: () => void): void {
    const result = this.store.safeWrite(label, write);
    if (!result.ok && result.reason === "error")
      console.error(`[run] ${label} was not recorded: ${String(result.error)}`);
  }
}

export function statusLine({ record, body }: ObservedCitizen): string {
  const up = body.connected && !body.isDeceased();
  const at = up ? body.position() : undefined;
  const inventory = up
    ? body
        .inventory()
        .map((item) => `${item.name} x${item.count}`)
        .join(", ") || "empty"
    : "unknown";
  const number = (value: number | undefined) =>
    up && value !== undefined ? Math.round(value) : "?";
  return [
    `[status] ${record.name} ${record.status}`,
    `hp ${number(record.health)} food ${number(record.hunger)}`,
    at ? `at ${Math.round(at.x)},${Math.round(at.y)},${Math.round(at.z)}` : "position unknown",
    `task ${record.currentTask ?? "none"} (${record.decisionSource ?? "no decision yet"})`,
    `inv ${inventory}`,
  ].join(" | ");
}
