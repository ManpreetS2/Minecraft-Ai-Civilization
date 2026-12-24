import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "@civ/cognition";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  offlineRegistry,
  OFFLINE_2V2_ASSIGNMENTS,
  type CitizenAssignment,
} from "@civ/cognition/routing";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import {
  createEvent,
  loadConfig,
  ok,
  workspaceRoot,
  type BodyObservation,
  type SimEvent,
} from "@civ/shared";
import { inviteByChoice, joinByChoice, leaveByChoice } from "./community-config.js";
import { AgentManager } from "./manager.js";
import { addOperatorNote } from "./run-record.js";
import { runReport } from "./run-report.js";
import { CivilizationStore } from "./store.js";

vi.mock("./planner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./planner.js")>()),
  planCitizen: () => ({ task: "observe", goal: "offline", source: "planner", reason: "none" }),
}));

const ATLAS = "citizen_atlas";
const COMMUNITIES = [
  { id: "north", memberIds: ["gpt-a", "claude-a"] },
  { id: "south", memberIds: ["gpt-b", "claude-b"] },
];

const dirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "civ-run-"));
  dirs.push(dir);
  return join(dir, "civ.sqlite");
}

function fakeBody(name: string, state: { x: number; age?: number }) {
  return {
    connected: true,
    isDeceased: () => false,
    isAwaitingRespawn: () => false,
    getBot: () => (state.age === undefined ? null : { time: { age: state.age } }),
    inventory: () => [{ name: "oak_log", count: 3 }],
    position: () => ({ x: state.x, y: 64, z: 0 }),
    observe: (): BodyObservation => ({
      username: name,
      connected: true,
      spawned: true,
      health: 18,
      food: 15,
      position: { x: state.x, y: 64, z: 0 },
      inventory: [{ name: "oak_log", count: 3 }],
      players: [],
      nearby: [],
    }),
    nearbyPlayers: () => [],
    lookAround: () => undefined,
    reconnectAttempts: () => 0,
    whisperTo: (to: readonly string[]) => ok({ sent: [...to] }, 0),
    chat: async (message: string) => ok({ message }, 0),
    connect: async () => ok({ username: name }, 0),
    disconnect: async () => undefined,
    stopPathfinding: () => undefined,
    markDeceased: () => undefined,
  };
}

/** Two communities of one GPT and one Claude citizen, on the real registry with scripted replies. */
function world(
  extraEnv: Record<string, string> = {},
  assignments: readonly CitizenAssignment[] = OFFLINE_2V2_ASSIGNMENTS,
) {
  const path = dbPath();
  const config = loadConfig({
    DATABASE_PATH: path,
    LLM_PROVIDER: "none",
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: "1",
    SIM_CITIZEN_COUNT: "0",
    HUMAN_DIRECTIVES_ENABLED: "false",
    COMMUNITIES_JSON: JSON.stringify(COMMUNITIES),
    ...extraEnv,
  });
  const fixture = offlineRegistry({ script: () => ({}), assignments });
  const store = new CivilizationStore(path);
  const manager = new AgentManager(config, store, { cognitionRouter: fixture.registry });
  cleanups.push(async () => {
    await manager.stop();
  });
  const age = { value: 1000 };
  const bodies = new Map<string, { x: number; age?: number }>();
  const citizens = (manager as unknown as { citizens: Map<string, unknown> }).citizens;
  for (const [index, a] of OFFLINE_2V2_ASSIGNMENTS.entries()) {
    store.upsertCitizen({
      id: a.citizenId,
      name: a.citizenName,
      minecraftUsername: a.citizenName,
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "online",
    });
    const state = {
      x: a.citizenId.endsWith("-a") ? index : 500 + index,
      get age() {
        return age.value;
      },
    };
    bodies.set(a.citizenId, state);
    citizens.set(a.citizenId, {
      record: store.getCitizen(a.citizenId)!,
      body: fakeBody(a.citizenName, state) as unknown as MinecraftBody,
      busy: false,
      lastLlmAt: 0,
      lastChatAt: 0,
    });
  }
  const recorder = manager["recorder"];
  const roster = OFFLINE_2V2_ASSIGNMENTS.map((a) => ({ id: a.citizenId, name: a.citizenName }));
  const begin = () => recorder.begin(roster, () => manager.list());
  const tick = async (id: string) => {
    await (manager["tickCitizen"](
      citizens.get(id) as never,
      store.getSettlement(),
      ["NEED_WOOD", "NEED_STONE"],
      "build",
    ) as Promise<void>);
    await vi.waitFor(() => expect(manager.pendingOps()).toBe(0));
  };
  const rows = (sql: string) => store.db.prepare(sql).all() as Array<Record<string, unknown>>;
  return { path, config, store, manager, recorder, fixture, bodies, age, begin, tick, rows };
}

const at = (type: SimEvent["type"], payload: Record<string, unknown>, id: string) =>
  createEvent(type, payload, id);

describe("run manifest", () => {
  it("records run id, git SHA, redacted config, citizens and the operator's seed", () => {
    const w = world({
      SIM_RUN_ID: "demo-1",
      WORLD_SEED: "8675309",
      OPENAI_API_KEY: "sk-very-secret",
      OPENAI_BASE_URL: "https://user:hunter2@api.openai.com/v1?token=abc123",
    });
    w.begin();
    const [segment] = w.rows("SELECT * FROM run_segments");
    const raw = String(segment!.manifest);
    const manifest = JSON.parse(raw);
    expect(manifest.runId).toBe("demo-1");
    expect(manifest.gitSha).toMatch(/^[0-9a-f]{40}$|^unknown$/);
    expect(manifest.worldSeed).toBe("8675309");
    expect(manifest.config.MINECRAFT_VERSION).toBe("1.21.11");
    expect(manifest.citizens).toHaveLength(4);
    const claude = manifest.citizens.find((c: { id: string }) => c.id === "claude-b");
    const assigned = OFFLINE_2V2_ASSIGNMENTS.find((a) => a.citizenId === "claude-b")!;
    expect(claude).toMatchObject({
      community: "south",
      provider: "claude",
      model: assigned.model,
      authentication: `api-key from env ${assigned.credential.env}`,
    });
    for (const secret of ["sk-very-secret", "hunter2", "abc123", "synthetic-"])
      expect(raw).not.toContain(secret);
  });

  it("is written when the manager starts and closed when it stops", async () => {
    const path = dbPath();
    const config = loadConfig({
      DATABASE_PATH: path,
      LLM_ENABLED: "false",
      SIM_CITIZEN_COUNT: "0",
    });
    const manager = new AgentManager(config);
    await manager.start();
    await manager.stop();
    const db = new Database(path, { readonly: true });
    const row = db.prepare("SELECT * FROM run_segments").get() as Record<string, unknown>;
    db.close();
    expect(row.ended_at).toBeTruthy();
    expect(JSON.parse(String(row.manifest)).worldSeed).toBeNull();
  });
});

describe("model calls", () => {
  it("persists model id, tokens and estimated cost for each routed call", async () => {
    const w = world();
    w.begin();
    await w.tick("gpt-a");
    await w.tick("claude-b");
    const calls = w.rows("SELECT * FROM model_calls ORDER BY citizen_id");
    expect(calls.map((c) => c.citizen_id)).toEqual(["claude-b", "gpt-a"]);
    for (const call of calls) {
      expect(call.model).toBeTruthy();
      expect(call.input_tokens).toBeGreaterThan(0);
      expect(call.output_tokens).toBeGreaterThan(0);
      expect(call.estimated_cost_usd).toBeGreaterThan(0);
    }
  });

  it("persists calls from the single configured cloud provider too", async () => {
    const path = dbPath();
    vi.stubGlobal("fetch", async () =>
      Response.json({
        id: "resp_1",
        output_text: JSON.stringify({ goal: "explore", priority: 1, reason: "look" }),
        usage: { input_tokens: 120, output_tokens: 9 },
      }),
    );
    const config = loadConfig({
      DATABASE_PATH: path,
      LLM_ENABLED: "true",
      LLM_PROVIDER: "openai",
      CLOUD_LLM_ENABLED: "true",
      OPENAI_API_KEY: "synthetic",
      SIM_CITIZEN_COUNT: "0",
    });
    // Cloud requests need the run's approval.
    const paidGate = PaidRequestGate.fromApproval(
      {
        ownerApprovalReference: "test",
        runId: "record-test",
        maxRequests: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { env: { [PAID_RUN_APPROVAL_ENV]: "record-test" } },
    );
    const manager = new AgentManager(config, undefined, { paidGate });
    cleanups.push(() => manager.stop());
    manager["recorder"].begin([{ id: ATLAS, name: "Atlas" }], () => []);
    await manager["cognition"].decide({
      citizenName: "Atlas",
      inventory: [],
      settlementNeeds: [],
      memories: [],
      nearbyCitizens: [],
    });
    expect(manager.store.db.prepare("SELECT * FROM model_calls").get()).toMatchObject({
      citizen_id: ATLAS,
      model: "gpt-4o-mini",
      input_tokens: 120,
      output_tokens: 9,
    });
  });
});

describe("samples and report", () => {
  it("measures TPS and the distance between communities, and reports the latest run", async () => {
    const w = world({ SIM_RUN_ID: "demo-2" });
    let now = Date.parse("2026-12-22T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.unshift(() => void vi.useRealTimers());
    vi.setSystemTime(now);
    w.begin();
    w.recorder.sample();
    await w.tick("gpt-a");
    now += 10_000;
    vi.setSystemTime(now);
    w.age.value += 150;
    w.bodies.get("gpt-b")!.x = 5;
    w.recorder.sample();
    for (const event of [
      at("ActionCompleted", { action: "eatFood" }, "gpt-a"),
      at("ActionFailed", { action: "mineBlock", code: "NO_PATH" }, "gpt-a"),
      at("CitizenBodyDied", { cause: "drown" }, "claude-a"),
      at(
        "ConversationOccurred",
        { message: "hi", speakerId: "gpt-a", listenerIds: ["gpt-b"], cause: "citizen_choice" },
        "gpt-a",
      ),
      at("HumanDirectiveIssued", { id: "d1" }, "gpt-b"),
    ])
      w.manager.events.emit(event);
    await w.manager.stop();

    const report = runReport(w.path);
    expect(report).toContain("demo-2");
    expect(report).toContain("15.0 TPS");
    expect(report).toMatch(/closest sampled distance.*3\.0 blocks/i);
    expect(report).toContain("Cross-community conversations: 1");
    expect(report).toContain("NO_PATH 1");
    expect(report).toContain("eatFood 1");
    expect(report).toContain("drown");
    expect(report).toContain("Human directives: 1");
    expect(report).toContain("Restarts: 0");
    expect(report).toContain("Duration: 0m 10s");
  });

  it("says unmeasured instead of zero, and never writes to the database", async () => {
    const w = world();
    w.bodies.clear();
    w.manager["citizens"].clear();
    w.recorder.begin(
      [
        { id: "gpt-a", name: "Ada" },
        { id: "gpt-b", name: "Bo" },
      ],
      () => [],
    );
    await w.manager.stop();
    const before = readFileSync(w.path);
    const report = runReport(w.path);
    expect(readFileSync(w.path).equals(before)).toBe(true);
    expect(report).toMatch(/Ticks\/TPS: not measured/);
    expect(report).toMatch(/Tokens: not measured/);
    expect(report).toMatch(/Cost: not measured/);
    expect(report).toMatch(/Distance between communities: not measured/);
    expect(report).toContain("none observed");
    expect(report).not.toMatch(/Tokens: 0|\$0\.0000|0\.0 TPS/);
  });

  it("counts restarts under one run id and leaves earlier runs out", () => {
    const w = world({ SIM_RUN_ID: "demo-3" });
    w.begin();
    w.recorder.end();
    w.begin();
    w.recorder.end();
    expect(runReport(w.path)).toContain("Restarts: 1");
  });

  it("explains a database with no recorded run", () => {
    const path = dbPath();
    new CivilizationStore(path).close();
    expect(runReport(path)).toContain("No run has been recorded");
  });
});

describe("start conditions and operator notes", () => {
  const ROSTER = [
    { id: "gpt-a", name: "Ada" },
    { id: "gpt-b", name: "Bo" },
  ];
  type Spot = { x: number; pack?: Array<{ name: string; count: number }>; biome?: string };
  /** The real start path, with bodies standing where `spots` says. */
  async function startAt(path: string, spots: Record<string, Spot>) {
    const config = loadConfig({
      DATABASE_PATH: path,
      LLM_ENABLED: "false",
      SIM_RUN_ID: "demo-9",
      HUMAN_DIRECTIVES_ENABLED: "false",
      COMMUNITIES_JSON: JSON.stringify([
        { id: "north", memberIds: ["gpt-a"] },
        { id: "south", memberIds: ["gpt-b"] },
      ]),
    });
    const manager = new AgentManager(config, undefined, {
      roster: ROSTER,
      requireAllSpawned: true,
      bodyFactory: ({ username }) => {
        const { x, pack = [], biome } = spots[username]!;
        const bot = {
          entity: { position: { x, y: 64, z: -3.5 } },
          blockAt: () => (biome ? { biome: { name: biome } } : null),
          game: { dimension: "overworld", gameMode: "survival", difficulty: "easy" },
          time: { age: 1, timeOfDay: 40 },
          health: 20,
          food: 20,
          inventory: {},
        };
        const body = { ...fakeBody(username, { x }), getBot: () => bot, carried: () => pack };
        return body as unknown as MinecraftBody;
      },
    });
    manager["interruptibleDelay"] = async () => undefined;
    cleanups.push(() => manager.stop());
    await manager.start();
    return manager;
  }

  it("reports where and with what each citizen first started, not where a restart found them", async () => {
    const path = dbPath();
    const pack = [{ name: "iron_helmet", count: 1 }];
    const first = await startAt(path, {
      Ada: { x: 10.5, biome: "plains" },
      Bo: { x: 160.5, pack },
    });
    await first.stop();
    await (await startAt(path, { Ada: { x: 900 }, Bo: { x: 901 } })).stop();

    const report = runReport(path);
    expect(report).toContain("Restarts: 1");
    expect(report).toContain(
      "Ada: at 10,64,-4, plains (overworld); survival, health 20, food 20; empty inventory",
    );
    expect(report).toMatch(/Bo: at 160,64,-4, unknown biome .*NOT EMPTY, carrying iron_helmet x1/);
    expect(report).toContain("World: difficulty easy, time of day 40");
    expect(report).toContain("Between communities: 150 blocks");
  });

  it("measures the distance between the first groups, also when a citizen left before a restart", async () => {
    const path = dbPath();
    const first = await startAt(path, { Ada: { x: 10 }, Bo: { x: 160 } });
    expect(leaveByChoice(first.store, "gpt-b")).toBe("south");
    await first.stop();
    await (await startAt(path, { Ada: { x: 900 }, Bo: { x: 901 } })).stop();

    expect(runReport(path)).toContain("Between communities: 150 blocks");
  });

  it("still lists the shelter of a group whose last member joined the other before a restart", async () => {
    const path = dbPath();
    const first = await startAt(path, { Ada: { x: 10 }, Bo: { x: 160 } });
    inviteByChoice(first.store, "gpt-a", "gpt-b");
    leaveByChoice(first.store, "gpt-b");
    joinByChoice(first.store, "gpt-b", "gpt-a");
    expect(first.store.getCommunityDirectory().communityOf("gpt-b")).toBe("north");
    await first.stop();
    await (await startAt(path, { Ada: { x: 900 }, Bo: { x: 901 } })).stop();

    expect(runReport(path)).toContain("## Shelters\nnorth: none\nsouth: none\n");
  });

  it("takes an operator's note while the run is going, for that run's report only", async () => {
    const path = dbPath();
    const manager = await startAt(path, { Ada: { x: 0 }, Bo: { x: 9 } });
    expect(addOperatorNote(path, "tp Ada to 0 64 0:\n stuck in a tree")).toBe("demo-9");
    expect(() => addOperatorNote(path, "  ")).toThrow(/empty/);
    const told = [
      ...manager.store.getMemories("gpt-a", 100),
      ...manager.store.listPersistentFacts("gpt-a", 100),
      ...manager.store.recentEvents(100),
    ];
    expect(JSON.stringify(told)).not.toContain("stuck in a tree");
    await manager.stop();
    expect(runReport(path)).toMatch(/Operator notes: 1\n- 20\S+ tp Ada to 0 64 0: stuck in a tree/);
  });

  it("says so when nothing was measured or noted, also for a database from before this existed", () => {
    const w = world();
    w.begin();
    w.recorder.end();
    expect(runReport(w.path)).toMatch(/## Start conditions\nnot measured/);
    w.store.db.exec("DROP TABLE citizen_starts; DROP TABLE operator_notes");
    expect(runReport(w.path)).toMatch(/not measured[\s\S]*Operator notes: none written/);
  });
});

describe("observer output", () => {
  it("prints one status line per citizen", async () => {
    const w = world();
    w.begin();
    await w.tick("gpt-a");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    w.recorder.logStatus();
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\[status\] .*hp 18 food 15 .*inv oak_log x3/);
  });

  it("keeps observer-only records out of every citizen prompt", async () => {
    const w = world({ SIM_RUN_ID: "OBSERVER-RUN-ID", WORLD_SEED: "424242424242" });
    w.bodies.get("gpt-b")!.x = 77_777;
    w.begin();
    for (let round = 0; round < 2; round += 1) {
      w.recorder.sample();
      for (const a of OFFLINE_2V2_ASSIGNMENTS) await w.tick(a.citizenId);
    }
    const sent = [
      ...w.fixture.openai.calls.map((c) => c.body),
      ...[...w.fixture.claude.values()].map((t) => JSON.stringify(t.calls)),
    ].join("\n");
    expect(w.rows("SELECT * FROM model_calls").length).toBe(8);
    for (const hidden of [
      "OBSERVER-RUN-ID",
      "424242424242",
      "77777",
      "gitSha",
      "estimated_cost",
      "estimatedCost",
      "[status]",
      "TPS",
      "api-key",
    ])
      expect(sent).not.toContain(hidden);
  });
});

const section = (report: string, heading: string) =>
  report.split(`## ${heading}`)[1]!.split("\n## ")[0]!;

describe("the report does not overstate", () => {
  it("separates model answers from fallbacks, failures and local refusals", async () => {
    // A one-token input limit makes the local budget refuse before anything is sent.
    const assignments = OFFLINE_2V2_ASSIGNMENTS.map((a) => {
      if (a.citizenId === "gpt-a")
        return { ...a, maxInputTokens: 1, fallback: { kind: "heuristic" as const } };
      if (a.citizenId === "claude-b") return { ...a, maxInputTokens: 1 };
      return a;
    });
    const w = world({}, assignments);
    w.begin();
    for (const id of ["gpt-a", "claude-b", "gpt-b"]) await w.tick(id);
    const report = runReport(w.path);

    const fallback = section(report, "GPT-A");
    expect(fallback).toContain("Decisions by the model: none recorded");
    expect(fallback).toMatch(/Answers from a fallback or heuristic, not a model: 1 \(/);
    expect(fallback).toContain("Model calls: none sent");
    expect(fallback).toContain("Refused before sending (local limits): 1");
    expect(fallback).not.toMatch(/Model calls:.*failed|got no answer/);

    const refused = section(report, "Claude-B");
    expect(refused).toContain("Refused before sending (local limits): 1");
    expect(refused).not.toMatch(/gpt|claude-\S+ failed|no answer/);
    expect(refused).toContain("Tokens: not measured (no call was sent)");

    const real = section(report, "GPT-B");
    expect(real).toMatch(/Decisions by the model: 1 \(/);
    expect(real).not.toContain("fallback or heuristic, not a model");
    expect(real).not.toContain("Refused before sending");
  });

  it("records Ollama calls and says their cost is not measured", async () => {
    const path = dbPath();
    vi.stubGlobal("fetch", async () =>
      Response.json({
        message: { content: JSON.stringify({ goal: "explore", priority: 1, reason: "look" }) },
        prompt_eval_count: 50,
        eval_count: 7,
      }),
    );
    const config = loadConfig({
      DATABASE_PATH: path,
      LLM_ENABLED: "true",
      LLM_PROVIDER: "ollama",
      SIM_CITIZEN_COUNT: "0",
    });
    const manager = new AgentManager(config);
    cleanups.push(() => manager.stop());
    manager["recorder"].begin([{ id: ATLAS, name: "Atlas" }], () => []);
    manager["recorder"].decisionStarted(ATLAS);
    await manager["cognition"].decide({
      citizenName: "Atlas",
      inventory: [],
      settlementNeeds: [],
      memories: [],
      nearbyCitizens: [],
    });
    manager["recorder"].decisionEnded(ATLAS, "explore");
    const report = runReport(path);
    expect(report).toContain("Decisions by the model: 1 (explore 1)");
    expect(report).toContain("Model calls: 1 (qwen3.5:9b ok 1)");
    expect(report).toContain("Tokens: 50 in, 7 out");
    expect(report).toContain("Cost: not measured (no call had a price)");
  });

  it("lists only physical actions as physical", () => {
    const w = world();
    w.begin();
    for (const event of [
      at("ActionCompleted", { action: "mineBlock" }, "gpt-a"),
      at("ActionCompleted", { action: "observeNearby" }, "gpt-a"),
      at("ActionCompleted", { action: "claimHome" }, "gpt-a"),
      at("ActionFailed", { action: "communicate", code: "NO_LISTENER" }, "gpt-a"),
      at("ActionFailed", { action: "deferCapability", code: "DEFERRED" }, "gpt-a"),
      at("ActionFailed", { action: "blocked", code: "BLOCKED" }, "gpt-a"),
    ])
      w.manager.events.emit(event);
    const mine = section(runReport(w.path), "GPT-A");
    expect(mine).toContain("Physical actions succeeded: 1 (mineBlock 1)");
    expect(mine).toContain("Physical actions failed, by code: none recorded");
    expect(mine).toContain(
      "Not physical, left out above: blocked 1, claimHome 1, communicate 1, deferCapability 1, observeNearby 1",
    );
  });

  it("says the git state is unknown and how many calls had no price", () => {
    const w = world();
    w.begin();
    const call = {
      citizenId: "gpt-a",
      citizenName: "GPT-A",
      provider: "openai",
      model: "gpt-4o-mini",
      trigger: "routine_deliberation",
      startedAt: new Date().toISOString(),
      latencyMs: 5,
    };
    w.recorder.modelCall({
      ...call,
      id: "priced",
      ok: true,
      inputTokens: 10,
      outputTokens: 2,
      estimatedCostUsd: 0.5,
    });
    w.recorder.modelCall({ ...call, id: "unpriced", ok: false });
    w.store.db.exec(`UPDATE run_segments SET manifest = json_set(manifest, '$.gitDirty', NULL)`);
    const report = runReport(w.path);
    expect(report).toContain("(uncommitted changes: unknown)");
    expect(report).toContain("Cost: $0.500000 estimated from list prices (1 call(s) had no price)");
  });

  it("answers a missing or wrong database path with one sentence", () => {
    const notADatabase = dbPath();
    writeFileSync(notADatabase, "this is not a database, only text ".repeat(20));
    for (const path of [dbPath(), notADatabase]) {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "apps/orchestrator/src/run-report.ts", path],
        { cwd: workspaceRoot(), encoding: "utf8" },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim().split("\n")).toHaveLength(1);
      expect(result.stderr).toContain(`Cannot read a run from ${path}`);
    }
  }, 30_000);
});
