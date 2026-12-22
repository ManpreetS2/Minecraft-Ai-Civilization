import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offlineRegistry, OFFLINE_2V2_ASSIGNMENTS } from "@civ/cognition/routing";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import { createEvent, loadConfig, ok, type BodyObservation, type SimEvent } from "@civ/shared";
import { AgentManager } from "./manager.js";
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
function world(extraEnv: Record<string, string> = {}) {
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
  const fixture = offlineRegistry({ script: () => ({}) });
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
    const manager = new AgentManager(config);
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
