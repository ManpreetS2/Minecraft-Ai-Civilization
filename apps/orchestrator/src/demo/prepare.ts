import { existsSync } from "node:fs";
import { join } from "node:path";
import { AgentManager, applyCommunityConfig, CivilizationStore } from "@civ/agent-core";
import type { AgentManagerHooks } from "@civ/agent-core";
import {
  CitizenProviderRegistry,
  ClaudeTransportError,
  createJsonFileCitizenSessionStore,
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  preflightCitizenAssignments,
} from "@civ/cognition/routing";
import { BodyLock, DuplicateBodyError } from "@civ/minecraft-adapter";
import { loadConfig, type AppConfig } from "@civ/shared";
import type { ClaudeTransportFactory } from "./claude-transport.js";
import type { DemoConfig } from "./config.js";

const RUN_META_KEY = "demo_run";

type RunRecord = { runId: string; startedAt?: string; endsAt?: string };

export type PrepareOptions = {
  demo: DemoConfig;
  /** Server settings and API keys. */
  env: Record<string, string | undefined>;
  /** Read before any .env file was loaded: the operator approves each launch in their own console. */
  paidApproval: string | undefined;
  dataDir: string;
  claudeTransportFor: ClaudeTransportFactory | undefined;
  /** Offline tests only. A supplied fetch is not a paid request. */
  fetchImpl?: typeof fetch;
  bodyFactory?: AgentManagerHooks["bodyFactory"];
  now?: () => Date;
};

export type PreparedDemo = {
  config: AppConfig;
  manager: AgentManager;
  registry: CitizenProviderRegistry;
  /** Call once every citizen has spawned. Returns how long the run still has, in milliseconds. */
  beginClock(): number;
  release(): void;
};

/** The server address comes from the environment; everything that shapes the experiment does not. */
function demoAppConfig(demo: DemoConfig, env: PrepareOptions["env"], runDir: string): AppConfig {
  return loadConfig({
    ...env,
    DATABASE_PATH: join(runDir, "civilization.sqlite"),
    COMMUNITIES_JSON: JSON.stringify(demo.communities),
    DEMO_PROFILE: "none",
    DEMO_RUN_MINUTES: String(Math.ceil(demo.runMinutes)),
    SIM_CITIZEN_COUNT: "4",
    SIM_PERMADEATH_ENABLED: "false",
    SIM_ASSIGN_WORK_ROLES: "false",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_PROVIDER: "none",
    LLM_COOLDOWN_MS: String(demo.decisionCooldownSeconds * 1000),
    AUTO_START_PAPER: "false",
  });
}

/** Throws, having connected nothing, when this launch may not run. */
export function prepareDemo(options: PrepareOptions): PreparedDemo {
  const { demo, env, claudeTransportFor } = options;
  const now = options.now ?? (() => new Date());
  const gate = PaidRequestGate.fromApproval(
    demo.paidRequests ? { ...demo.paidRequests, runId: demo.runId } : undefined,
    { env: { [PAID_RUN_APPROVAL_ENV]: options.paidApproval }, now },
  );
  const refusal = gate.refusal();

  const problems: string[] = [];
  const claude = demo.citizens.filter((c) => c.family === "claude");
  if (!claudeTransportFor) {
    problems.push(
      `cannot start Claude citizens ${claude.map((c) => c.citizenName).join(", ")}: no live Claude ` +
        "Messages transport is wired (liveClaudeTransportFactory in apps/orchestrator/src/demo/claude-transport.ts)",
    );
  }
  if (!options.fetchImpl && refusal) {
    problems.push(
      `paid requests are OFF (${refusal}). To turn them on, fill in "paidRequests" in the demo file ` +
        `and type: set ${PAID_RUN_APPROVAL_ENV}=${demo.runId}`,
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

  const runDir = join(options.dataDir, demo.runId);
  const config = demoAppConfig(demo, env, runDir);
  const lock = new BodyLock("demo-run", runDir);
  try {
    lock.acquire();
  } catch (error) {
    if (!(error instanceof DuplicateBodyError)) throw error;
    throw new Error(`run '${demo.runId}' is already running on this database`, { cause: error });
  }
  // BodyLock lets its own process take a lock twice, which is right for a body and wrong here.
  if (heldRuns.has(lock.filePath)) {
    throw new Error(`run '${demo.runId}' is already running on this database`);
  }
  heldRuns.add(lock.filePath);
  const release = (): void => {
    heldRuns.delete(lock.filePath);
    lock.release();
  };

  let store: CivilizationStore | undefined;
  try {
    store = new CivilizationStore(config.DATABASE_PATH);
    const sessionsPath = join(runDir, "sessions.json");
    const prior = readRunRecord(store);
    assertMayResume(prior, demo, now(), existsSync(sessionsPath));
    for (const citizen of demo.citizens) {
      const stored = store.getCitizen(citizen.citizenId);
      if (stored && stored.name !== citizen.citizenName) {
        throw new Error(
          `${citizen.citizenId} was '${stored.name}' in this run; refusing to rename it`,
        );
      }
    }

    const registry = new CitizenProviderRegistry({
      runId: demo.runId,
      assignments: demo.citizens,
      experiment: demo.spend,
      resolveSecret: (ref) => env[ref.env],
      allowPaidRequests: refusal === undefined,
      fetchImpl: options.fetchImpl ?? gatedFetch(gate),
      claudeTransportFor: gatedClaude(gate, claudeTransportFor!),
      store: createJsonFileCitizenSessionStore(sessionsPath),
      now,
    });
    applyCommunityConfig(store, config);
    const record: RunRecord = prior ?? { runId: demo.runId };
    const openStore = store;
    openStore.setMeta(RUN_META_KEY, JSON.stringify(record));

    const manager = new AgentManager(config, openStore, {
      cognitionRouter: registry,
      roster: demo.citizens.map((c) => ({ id: c.citizenId, name: c.citizenName })),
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
          openStore.setMeta(RUN_META_KEY, JSON.stringify(record));
        }
        return Math.max(0, Date.parse(record.endsAt) - now().getTime());
      },
      release,
    };
  } catch (error) {
    store?.close();
    release();
    throw error;
  }
}

const heldRuns = new Set<string>();

function readRunRecord(store: CivilizationStore): RunRecord | undefined {
  const raw = store.getMeta(RUN_META_KEY);
  return raw ? (JSON.parse(raw) as RunRecord) : undefined;
}

/** A database holds one run. A restart may resume it until its end time, never start another. */
function assertMayResume(
  prior: RunRecord | undefined,
  demo: DemoConfig,
  now: Date,
  hasSessions: boolean,
): void {
  if (!prior) return;
  if (prior.runId !== demo.runId) {
    throw new Error(`this database belongs to run '${prior.runId}', not '${demo.runId}'`);
  }
  if (!prior.endsAt) return; // never got as far as four spawned citizens
  if (now.getTime() >= Date.parse(prior.endsAt)) {
    throw new Error(`run '${demo.runId}' has already ended; choose a new runId for a new run`);
  }
  if (!hasSessions) {
    throw new Error(
      `run '${demo.runId}' has no sessions.json, so its spending is unknown; choose a new runId`,
    );
  }
}

/** Asked before every attempt, so an expired or used-up approval stops spending mid-run. */
function gatedFetch(gate: PaidRequestGate): typeof fetch {
  return async (input, init) => {
    const refused = gate.take();
    if (refused) throw new Error(`paid request refused: ${refused}`);
    return fetch(input, init);
  };
}

function gatedClaude(
  gate: PaidRequestGate,
  factory: ClaudeTransportFactory,
): ClaudeTransportFactory {
  return (assignment, apiKey) => {
    const transport = factory(assignment, apiKey);
    if (!transport.paid) return transport;
    return {
      paid: true,
      create: async (request, sendOptions) => {
        const refused = gate.take();
        if (refused) {
          throw new ClaudeTransportError({
            outcome: "not_sent",
            safeMessage: `paid request refused: ${refused}`,
          });
        }
        return transport.create(request, sendOptions);
      },
    };
  };
}
