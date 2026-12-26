import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  acquireRunLock,
  AgentManager,
  applyCommunityConfig,
  CivilizationStore,
} from "@civ/agent-core";
import type { AgentManagerHooks } from "@civ/agent-core";
import {
  CitizenProviderRegistry,
  type CitizenRegistryOptions,
  type CitizenSessionStore,
  createJsonFileCitizenSessionStore,
  DamagedRunError,
  type LocalCitizenAssignment,
  LocalModelRouter,
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  preflightCitizenAssignments,
} from "@civ/cognition/routing";
import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
import { loadConfig, type AppConfig } from "@civ/shared";
import { setVariableCommand } from "../commands.js";
import { rosterFor, type DemoConfig } from "./config.js";

const RUN_META_KEY = "demo_run";

type RunRecord = {
  runId: string;
  /** Who is in the run. Spending is saved per citizen id, so another id would start from zero. */
  roster: string;
  startedAt?: string;
  /** Null until the clock starts, so that a lost end time is not taken for a run that has not begun. */
  endsAt: string | null;
};

export type PrepareOptions = {
  demo: DemoConfig;
  /** Server settings and API keys. */
  env: Record<string, string | undefined>;
  /** Read before any .env file was loaded: the operator approves each launch in their own console. */
  paidApproval: string | undefined;
  dataDir: string;
  /** Offline tests only. Default: the live Messages transport, which asks the gate before each attempt. */
  claudeTransports?: (gate: PaidRequestGate) => CitizenRegistryOptions["claudeTransportFor"];
  /** Offline tests only. A supplied fetch is not a paid request. */
  fetchImpl?: typeof fetch;
  bodyFactory?: AgentManagerHooks["bodyFactory"];
  now?: () => Date;
};

export type PreparedDemo = {
  config: AppConfig;
  manager: AgentManager;
  registry: CitizenProviderRegistry | LocalModelRouter;
  /** Call once every citizen has spawned. Returns how long the run still has, in milliseconds. */
  beginClock(): number;
  release(): void;
};

/** The server address comes from the environment; everything that shapes the experiment does not. */
function demoAppConfig(demo: DemoConfig, env: PrepareOptions["env"], runDir: string): AppConfig {
  return loadConfig({
    ...env,
    DATABASE_PATH: join(runDir, "civilization.sqlite"),
    COMMUNITIES_JSON: demo.communities.length > 0 ? JSON.stringify(demo.communities) : undefined,
    DEMO_PROFILE: "none",
    DEMO_RUN_MINUTES: String(Math.ceil(demo.runMinutes)),
    SIM_RUN_ID: demo.runId,
    SIM_CITIZEN_COUNT: String(rosterFor(demo).length),
    SIM_PRIVATE_OWNERSHIP: String(rosterFor(demo).length === 1),
    SIM_GROUP_BUILDINGS: String(demo.groupBuildings),
    SIM_PERMADEATH_ENABLED: "false",
    SIM_ASSIGN_WORK_ROLES: "false",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_PROVIDER: "none",
    LLM_COOLDOWN_MS: String(demo.decisionCooldownSeconds * 1000),
    AUTO_START_PAPER: "false",
  });
}

type RegistryBuilder = (sessions: CitizenSessionStore) => PreparedDemo["registry"];

/** Throws when paid requests may not be sent or a citizen could not send one. */
function paidRegistry(options: PrepareOptions, now: () => Date): RegistryBuilder {
  const { demo, env } = options;
  const gate = PaidRequestGate.fromApproval(
    demo.paidRequests ? { ...demo.paidRequests, runId: demo.runId } : undefined,
    { env: { [PAID_RUN_APPROVAL_ENV]: options.paidApproval }, now },
  );
  const refusal = gate.refusal();
  const claudeTransportFor = (options.claudeTransports ?? liveClaudeTransportFactory)(gate);

  const problems: string[] = [];
  // The live Claude transport refuses every request while this is set.
  if (env.ANTHROPIC_CUSTOM_HEADERS || process.env.ANTHROPIC_CUSTOM_HEADERS) {
    problems.push("ANTHROPIC_CUSTOM_HEADERS is set; remove it before starting");
  }
  if (!options.fetchImpl && refusal) {
    problems.push(
      `paid requests are OFF (${refusal}). To turn them on, fill in "paidRequests" in the demo file ` +
        `and type: ${setVariableCommand(PAID_RUN_APPROVAL_ENV, demo.runId)}`,
    );
  }
  const preflight = preflightCitizenAssignments({
    assignments: demo.citizens,
    resolveSecret: (ref) => env[ref.env],
    allowPaidRequests: true,
    hasClaudeTransport: true,
  });
  problems.push(...preflight.problems);
  if (problems.length > 0) throw new Error(problems.join("\n"));

  return (sessions) => {
    const registry = new CitizenProviderRegistry({
      runId: demo.runId,
      assignments: demo.citizens,
      experiment: demo.spend,
      resolveSecret: (ref) => env[ref.env],
      allowPaidRequests: refusal === undefined,
      paidRequestGate: gate,
      fetchImpl: options.fetchImpl,
      claudeTransportFor,
      store: sessions,
      now,
    });
    // The registry has just restored the count of earlier launches.
    const usedUp = refusal === undefined ? gate.refusal() : undefined;
    if (usedUp) throw new Error(`paid requests are OFF (${usedUp})`);
    return registry;
  };
}

/** Free: nothing here knows a key, a paid provider or the paid gate, so there is nothing to approve. */
function localRegistry(
  demo: DemoConfig,
  assignment: LocalCitizenAssignment,
  now: () => Date,
): RegistryBuilder {
  return (store) =>
    new LocalModelRouter({
      runId: demo.runId,
      assignment,
      maxRequests: demo.spend.maxRequestsPerRun,
      store,
      now,
    });
}

/** Throws, having connected nothing, when this launch may not run. */
export function prepareDemo(options: PrepareOptions): PreparedDemo {
  const { demo, env } = options;
  const now = options.now ?? (() => new Date());
  const buildRegistry = demo.local
    ? localRegistry(demo, demo.local, now)
    : paidRegistry(options, now);

  const runDir = join(options.dataDir, demo.runId);
  const config = demoAppConfig(demo, env, runDir);
  const release = acquireRunLock(join(runDir, "run.lock"));
  if (!release) throw new Error(`run '${demo.runId}' is already running on this database`);

  let store: CivilizationStore | undefined;
  try {
    store = new CivilizationStore(config.DATABASE_PATH);
    const sessionsPath = join(runDir, "sessions.json");
    const prior = readRunRecord(store);
    const sessions = createJsonFileCitizenSessionStore(sessionsPath);
    assertMayResume(prior, demo, now(), existsSync(sessionsPath), sessions);
    const registry = buildRegistry(sessions);
    applyCommunityConfig(store, config);
    const record: RunRecord = prior ?? { runId: demo.runId, roster: rosterOf(demo), endsAt: null };
    const openStore = store;
    openStore.setMeta(RUN_META_KEY, JSON.stringify(record));

    const manager = new AgentManager(config, openStore, {
      cognitionRouter: registry,
      roster: rosterFor(demo).map((c) => ({ id: c.citizenId, name: c.citizenName })),
      requireAllSpawned: true,
      bodyFactory: options.bodyFactory,
    });
    return {
      config,
      manager,
      registry,
      beginClock: () => {
        if (!record.endsAt) {
          const started = now();
          record.startedAt = started.toISOString();
          record.endsAt = new Date(started.getTime() + demo.runMinutes * 60_000).toISOString();
          // Flushed to the disk: a power cut that lost this would give the run its full time again.
          openStore.db.pragma("synchronous = FULL");
          openStore.setMeta(RUN_META_KEY, JSON.stringify(record));
          openStore.db.pragma("synchronous = NORMAL");
        }
        return Math.max(0, Date.parse(record.endsAt) - now().getTime());
      },
      release,
    };
  } catch (error) {
    store?.close();
    release();
    throw plainStartError(error, demo, runDir);
  }
}

/** Says what is wrong with the saved run and what to do about it, instead of a raw parser or database error. */
function plainStartError(error: unknown, demo: DemoConfig, runDir: string): unknown {
  const code = String((error as { code?: unknown } | undefined)?.code ?? "");
  if (/^SQLITE_(BUSY|LOCKED|CANTOPEN|READONLY|PERM|FULL|IOERR)/.test(code)) {
    return new Error(
      `run '${demo.runId}' cannot start now: civilization.sqlite cannot be opened or written (${code}).\n` +
        `Close other programs that use ${runDir}, check that the disk is not full, then start again.`,
      { cause: error },
    );
  }
  let problem: string;
  if (error instanceof DamagedRunError) problem = error.message;
  else if (code.startsWith("SQLITE_"))
    problem = "civilization.sqlite is damaged and cannot be read";
  else return error;
  const unknown = error instanceof LostEndTimeError ? "the time it has left" : "its spending";
  const advice = demo.local
    ? "Then choose a new runId."
    : "Check the real spending in the provider's Console first. Then choose a new runId: it needs its own approval and has its own spending cap.";
  return new Error(
    `run '${demo.runId}' cannot continue: ${problem}, so ${unknown} is unknown.\n` +
      `Keep the folder ${runDir} as it is. ${advice}`,
    { cause: error },
  );
}

class LostEndTimeError extends DamagedRunError {}

function readRunRecord(store: CivilizationStore): RunRecord | undefined {
  const raw = store.getMeta(RUN_META_KEY);
  if (raw === undefined) return undefined;
  try {
    const record = JSON.parse(raw) as RunRecord | null;
    if (typeof record?.runId === "string" && typeof record.roster === "string") return record;
  } catch {
    // Reported below.
  }
  throw new DamagedRunError("the run's own record in civilization.sqlite is garbled");
}

function rosterOf(demo: DemoConfig): string {
  return rosterFor(demo)
    .map((c) => `${c.citizenId}=${c.citizenName}`)
    .sort()
    .join(", ");
}

/** A database holds one run. A restart may resume it until its end time, never start another. */
function assertMayResume(
  prior: RunRecord | undefined,
  demo: DemoConfig,
  now: Date,
  hasSessions: boolean,
  sessions: CitizenSessionStore,
): void {
  if (!prior) {
    // A session file without its matching run metadata is not evidence of a fresh spending allowance.
    if (hasSessions)
      throw new DamagedRunError(
        "there is a sessions.json but civilization.sqlite has no record of the run",
      );
    return;
  }
  if (prior.runId !== demo.runId) {
    throw new Error(`this database belongs to run '${prior.runId}', not '${demo.runId}'`);
  }
  if (prior.roster !== rosterOf(demo)) {
    throw new Error(
      `run '${demo.runId}' was started with different citizens (${prior.roster}); choose a new runId`,
    );
  }
  const notStarted = prior.endsAt === null && prior.startedAt === undefined;
  if (!notStarted && !Number.isFinite(Date.parse(String(prior.endsAt)))) {
    throw new LostEndTimeError("its saved end time is missing or damaged");
  }
  if (prior.endsAt && now.getTime() >= Date.parse(prior.endsAt)) {
    throw new Error(`run '${demo.runId}' has already ended; choose a new runId for a new run`);
  }
  if (!hasSessions) {
    throw new DamagedRunError("sessions.json is missing");
  }
  // The registry initializes missing or foreign-run records as fresh accounts. On a demo relaunch,
  // that would forgive previously paid requests or dollars, even when sessions.json is valid JSON.
  for (const citizen of rosterFor(demo)) {
    const record = sessions.load(citizen.citizenId);
    if (
      !record ||
      record.schemaVersion !== 1 ||
      record.runId !== demo.runId ||
      record.citizenId !== citizen.citizenId ||
      record.citizenName !== citizen.citizenName
    ) {
      throw new DamagedRunError(`sessions.json has no matching record for '${citizen.citizenId}'`);
    }
  }
}
