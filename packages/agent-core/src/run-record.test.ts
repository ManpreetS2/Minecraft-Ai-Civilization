import {
  OllamaProvider,
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  type CloudDecisionRecord,
} from "@civ/cognition";
import { inspect } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  offlineRegistry,
  OFFLINE_2V2_ASSIGNMENTS,
  type CitizenAssignment,
  type CitizenRegistryOptions,
  type ScriptedReply,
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

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFileSync: vi.fn(original.execFileSync) };
});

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
  vi.unstubAllEnvs();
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
  script: (citizen: string) => ScriptedReply = () => ({}),
  registry: Partial<CitizenRegistryOptions> = {},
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
  const fixture = offlineRegistry({ script, assignments, ...registry });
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

  it("gives git no key from the environment, and lets it leave no background process", () => {
    const fake = "synthetic-key-for-this-test";
    for (const name of ["DEMO_KEY_ATLAS", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "SOME_NEW_NAME"])
      vi.stubEnv(name, fake);
    vi.mocked(execFileSync).mockClear();
    const w = world();
    w.begin();
    const calls = vi.mocked(execFileSync).mock.calls as unknown as Array<
      [string, string[], { env?: NodeJS.ProcessEnv }]
    >;
    expect(calls.map(([command, args]) => [command, ...args.slice(0, 3)])).toEqual([
      ["git", "-c", "core.fsmonitor=false", "status"],
      ["git", "-c", "core.fsmonitor=false", "rev-parse"],
    ]);
    for (const [, , options] of calls)
      expect(JSON.stringify(options.env ?? process.env)).not.toContain(fake);
    const [segment] = w.rows("SELECT * FROM run_segments");
    const manifest = JSON.parse(String(segment!.manifest));
    expect(manifest.gitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.gitDirty).not.toBeNull();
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
      model: "gpt-6-luna",
      input_tokens: 120,
      output_tokens: 9,
    });
  });
});

describe("the text of each request", () => {
  type Sent = { system: string; user: string };
  const sentBy = (w: ReturnType<typeof world>, id: string): Sent[] => {
    const claude = w.fixture.claude.get(id);
    if (claude)
      return claude.calls.map((c) => ({ system: c.system, user: c.messages[0]!.content }));
    return w.fixture.openai.calls.map(({ body }) => {
      const [system, user] = (JSON.parse(body) as { input: Array<{ content: string }> }).input;
      return { system: system!.content, user: user!.content };
    });
  };
  const saved = (w: ReturnType<typeof world>) =>
    w.rows("SELECT * FROM llm_calls ORDER BY timestamp, rowid");

  it.each(["gpt-a", "claude-a"])("is saved once, exactly as sent, for %s", async (id) => {
    const w = world();
    w.begin();
    await w.tick(id);
    const sent = sentBy(w, id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toContain("Inventory: oak_log x3");
    const rows = saved(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      citizen_id: id,
      ok: 1,
      goal: "gather_food",
      error: null,
      system_prompt: sent[0]!.system,
      prompt: sent[0]!.user,
    });
    // The same id leads to the tokens and cost.
    expect(w.rows("SELECT id FROM model_calls")).toEqual([{ id: rows[0]!.id }]);
  });

  it.each(["gpt-a", "claude-a"])("is saved once when %s has to retry", async (id) => {
    const w = world({}, OFFLINE_2V2_ASSIGNMENTS, () => ({ status: 503 }));
    w.begin();
    await w.tick(id);
    const sent = sentBy(w, id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    const rows = saved(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ok: 0, prompt: sent[0]!.user });
    expect(rows[0]!.error).toMatch(/503/);
  });

  it("is saved before the answer, so a crash or a cancelled request keeps it", async () => {
    const w = world({}, OFFLINE_2V2_ASSIGNMENTS, () => ({ hang: true }));
    w.begin();
    const ticking = w.tick("claude-a");
    await vi.waitFor(() => expect(sentBy(w, "claude-a")).toHaveLength(1));
    expect(saved(w)).toMatchObject([
      { ok: 0, error: "sent; no answer was used", prompt: sentBy(w, "claude-a")[0]!.user },
    ]);
    // Not a failed call on the dashboard while the model is still thinking.
    expect(w.store.recentLlmCalls()).toEqual([]);
    w.fixture.registry.providerFor("claude-a").cancel();
    await ticking;
    expect(saved(w)).toHaveLength(1);
  });

  it("holds nothing for a request that was refused before it left", async () => {
    const w = world(
      {},
      OFFLINE_2V2_ASSIGNMENTS.map((a) => ({ ...a, maxInputTokens: 10 })),
    );
    w.begin();
    await w.tick("gpt-a");
    expect(w.fixture.openai.calls).toHaveLength(0);
    expect(saved(w)).toMatchObject([{ ok: 0, prompt: null, system_prompt: null }]);
  });

  it("never holds a key, even one that got into the words", async () => {
    const w = world();
    w.begin();
    await w.fixture.registry.providerFor("gpt-a").decide({
      citizenName: "GPT-A",
      inventory: [],
      settlementNeeds: [],
      memories: ["heard synthetic-KEY_GPT_A and sk-ant-api03-abcdefghijklmnop"],
      nearbyCitizens: [],
    });
    expect(w.fixture.openai.calls[0]!.apiKey).toBe("synthetic-KEY_GPT_A");
    const text = JSON.stringify(saved(w));
    expect(text).toContain("heard [REDACTED] and [REDACTED]");
    expect(text).not.toMatch(/synthetic-|sk-ant|authorization|bearer/i);
  });

  it("never comes back to a citizen, an event or the dashboard", async () => {
    const w = world();
    const events: SimEvent[] = [];
    w.manager.events.on((event) => void events.push(event));
    w.begin();
    w.store.db
      .exec(`INSERT INTO llm_calls (id, citizen_id, timestamp, latency_ms, ok, system_prompt, prompt)
      VALUES ('old', 'gpt-a', '2026-01-01', 1, 1, 'MARKER', 'MARKER')`);
    await w.tick("gpt-a");
    await w.tick("gpt-b");
    await w.tick("claude-a");
    const sent = JSON.stringify([w.fixture.openai.calls, w.fixture.claude.get("claude-a")!.calls]);
    expect(sent).not.toContain("MARKER");
    w.manager["refreshSnapshot"]();
    const seen = JSON.stringify([w.manager.getSnapshot(), events, w.store.getMemories("gpt-a")]);
    expect(w.manager.getSnapshot().llmCalls.length).toBeGreaterThan(3);
    expect(seen).not.toMatch(/MARKER|Settlement needs:/);
  });

  it("does not stop the decision or its spending record when it cannot be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const w = world();
    w.begin();
    w.store.db
      .exec(`CREATE TRIGGER no_prompts BEFORE INSERT ON llm_calls WHEN NEW.prompt IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await w.tick("gpt-a");
    expect(w.fixture.openai.calls).toHaveLength(1);
    expect(saved(w)).toMatchObject([{ ok: 1, goal: "gather_food", prompt: null }]);
    const [call] = w.rows("SELECT * FROM model_calls");
    expect(call!.estimated_cost_usd).toBeGreaterThan(0);
    expect(w.fixture.registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd).toBeGreaterThan(0);
  });

  it("is saved for local Ollama too", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({
        message: { content: '{"goal":"explore","priority":1,"reason":"x"}' },
      });
    });
    const config = loadConfig({
      DATABASE_PATH: dbPath(),
      LLM_ENABLED: "true",
      LLM_PROVIDER: "ollama",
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
    const { messages } = JSON.parse(bodies[0]!) as { messages: Array<{ content: string }> };
    expect(manager.store.db.prepare("SELECT * FROM llm_calls").all()).toMatchObject([
      { citizen_id: ATLAS, system_prompt: messages[0]!.content, prompt: messages[1]!.content },
    ]);
  });

  it("is saved for the local model that answers when a cloud one is refused", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({
        message: { content: '{"goal":"explore","priority":1,"reason":"x"}' },
      });
    });
    const w = world(
      {},
      OFFLINE_2V2_ASSIGNMENTS.map((a) => ({
        ...a,
        maxInputTokens: 10,
        fallback: { kind: "loopback-ollama", host: "http://127.0.0.1:11434", model: "local" },
      })),
    );
    w.begin();
    await w.tick("gpt-a");
    const { messages } = JSON.parse(bodies[0]!) as { messages: Array<{ content: string }> };
    expect(saved(w)).toMatchObject([
      { citizen_id: "gpt-a", ok: 1, goal: "explore", prompt: messages[1]!.content },
    ]);
  });

  it("gets its columns in an older database, whose rows are kept", () => {
    const path = dbPath();
    const old = new Database(path);
    // This connection only prepares the old file.
    old.pragma("synchronous = OFF");
    old.exec(`CREATE TABLE llm_calls (id TEXT PRIMARY KEY, citizen_id TEXT, timestamp TEXT NOT NULL,
        latency_ms INTEGER NOT NULL, ok INTEGER NOT NULL, goal TEXT, reason TEXT, error TEXT);
      INSERT INTO llm_calls VALUES ('a', 'c1', '2026-01-01', 5, 1, 'explore', 'why', NULL);`);
    old.close();
    for (let launch = 0; launch < 2; launch += 1) {
      const store = new CivilizationStore(path);
      store.logLlmPrompt({ id: `n${launch}`, citizenId: "c1", system: "s", user: "u" });
      expect(store.db.prepare("SELECT * FROM llm_calls WHERE id = 'a'").get()).toMatchObject({
        goal: "explore",
        reason: "why",
        prompt: null,
      });
      store.close();
    }
  });

  it.each([
    ["a 40-request run", 40, 1],
    ["a 300-request 2v2 run", 300, 5],
  ])("stays small for %s at the largest size allowed", (_name, requests, maxMb) => {
    const store = new CivilizationStore(dbPath());
    const size = () =>
      Number(store.db.pragma("page_count", { simple: true })) *
      Number(store.db.pragma("page_size", { simple: true }));
    const before = size();
    // The demo files refuse a request above 16,000 bytes, keys and answer format included.
    for (let i = 0; i < requests; i += 1)
      store.logLlmPrompt({ id: `r${i}`, system: "s".repeat(3_000), user: "u".repeat(13_000) });
    expect(size() - before).toBeLessThan(maxMb * 1.3 * 1024 * 1024);
    store.close();
  });
});

describe("an error that quotes a key", () => {
  const KEY = "sk-fake-first-part\nsecond-part-of-it";
  /** Everything the owner's records and the dashboard hold. */
  const kept = (w: ReturnType<typeof world>, events: SimEvent[]) => {
    w.manager["refreshSnapshot"]();
    return JSON.stringify([
      w.rows("SELECT * FROM llm_calls"),
      w.rows("SELECT * FROM events"),
      w.manager.getSnapshot(),
      w.fixture.registry.evidenceLog(),
      events,
    ]);
  };

  it.each(["gpt-a", "claude-a"])("is stored and shown without it, for %s", async (id) => {
    const calls: CloudDecisionRecord[] = [];
    // Builds the request as fetch would, which is what fails. Nothing is sent.
    const send = (init?: RequestInit) => {
      new Request("https://offline.invalid", { method: "POST", headers: init?.headers });
      throw new Error("the key should have been refused");
    };
    const w = world({}, OFFLINE_2V2_ASSIGNMENTS, undefined, {
      resolveSecret: () => KEY,
      fetchImpl: async (_url, init) => send(init),
      claudeTransportFor: () => ({
        create: async () => send({ headers: { authorization: `Bearer ${KEY}` } }),
      }),
    });
    w.fixture.registry.onModelCall((call) => void calls.push(call));
    const events: SimEvent[] = [];
    w.manager.events.on((event) => void events.push(event));
    w.begin();
    await w.tick(id);
    const [row] = w.rows("SELECT error FROM llm_calls");
    expect(row!.error).toMatch(/\[REDACTED\].*invalid header value/);
    expect(events.some((event) => event.type === "LLMSkipped")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(kept(w, events) + JSON.stringify(calls)).not.toMatch(/first-part|second-part/);
  });

  it("is stored without it when any other provider throws it", async () => {
    const w = world();
    w.begin();
    const session = w.fixture.registry.providerFor("gpt-a");
    vi.spyOn(session, "decide").mockRejectedValue(new Error("bad key sk-fake-0123456789abcdefgh"));
    await w.tick("gpt-a");
    expect(w.rows("SELECT error FROM llm_calls")).toEqual([{ error: "bad key [REDACTED]" }]);
    expect(kept(w, [])).not.toContain("0123456789");
  });

  it.each(["gpt-a", "claude-a"])(
    "keeps the record and the hold of a sent %s request whose error loops",
    async (id) => {
      const fails = async () => {
        const a = new Error("a");
        a.cause = new Error("b", { cause: a });
        throw a;
      };
      const w = world({}, OFFLINE_2V2_ASSIGNMENTS, undefined, {
        fetchImpl: fails,
        claudeTransportFor: () => ({ create: fails }),
      });
      w.begin();
      await w.tick(id);
      expect(w.rows("SELECT ok, error FROM llm_calls")).toEqual([{ ok: 0, error: "a" }]);
      const [call] = w.rows("SELECT * FROM model_calls");
      expect(call).toMatchObject({ citizen_id: id, ok: 0, not_sent: 0 });
      expect(call!.unverified_hold_usd).toBeGreaterThan(0);
      const { citizens } = w.fixture.registry.accounting();
      expect(citizens[id]!.unverifiedHoldUsd).toBe(call!.unverified_hold_usd);
      expect(citizens[id]!.reservedUsd).toBe(0);
    },
  );

  it.each([
    "http://owner:fakepw@127.0.0.1:11434",
    "http://owner:100%fakepw@127.0.0.1:11434",
    "http://owner:fakepw@127.0.0.1:99999",
    "http://fakepw@127.0.0.1:11434",
    "http://o:x@fakepw@127.0.0.1:11434/",
    "http://o:x/fakepw@127.0.0.1:11434",
    "http://o:x fakepw@127.0.0.1:99999",
  ])("does not quote the login in the local Ollama address %s", async (address) => {
    // The real fetch refuses each of these addresses before it connects.
    const provider = new OllamaProvider(address, "local");
    const error = await provider
      .decide({
        citizenName: "Atlas",
        inventory: [],
        settlementNeeds: [],
        memories: [],
        nearbyCitizens: [],
      })
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error, { showHidden: true, depth: 10 })).toContain("[REDACTED]");
    expect(inspect(error, { showHidden: true, depth: 10 })).not.toContain("fakepw");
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
        "BodyReflex",
        {
          summary: "Lava was about to reach 1 64 2; the body walked to 3 64 2",
          result: "safe",
          healthBefore: 20,
          healthAfter: 18.5,
          durationMs: 900,
        },
        "claude-a",
      ),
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
    expect(report).toContain(
      "Cross-community conversations: 1\nCross-community gifts: none observed\nDistance",
    );
    expect(report).toContain("NO_PATH 1");
    expect(report).toContain("eatFood 1");
    expect(report).toContain("drown");
    expect(report).toMatch(
      /Reflexes from lava or fire, not chosen: 1\n- \S+ Lava was about to reach 1 64 2; the body walked to 3 64 2; result: safe; health 20 to 18.5; 0.9 s/,
    );
    expect(report).toContain("Human directives: 1");
    expect(report).toContain("Restarts: 0");
    expect(report).toContain("Duration: 0m 10s");
  });

  it("keeps the contact between two groups when one citizen joins the other's, also after a restart", async () => {
    const w = world({ SIM_RUN_ID: "demo-joined" });
    let now = Date.parse("2026-12-22T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.unshift(() => void vi.useRealTimers());
    const later = () => vi.setSystemTime((now += 10_000));
    const talk = () =>
      w.manager.events.emit(
        at(
          "ConversationOccurred",
          { message: "hi", speakerId: "gpt-a", listenerIds: ["claude-b"], cause: "citizen_choice" },
          "gpt-a",
        ),
      );
    vi.setSystemTime(now);
    w.begin();
    w.recorder.sample();
    const give = () => {
      const summary = "Atlas gave 2 bread to Theo";
      const gift = { item: "bread", count: 2, receiver: "claude-b", gift: true, summary };
      w.manager.events.emit(at("ItemTransferCompleted", gift, "gpt-a"));
    };
    later();
    talk();
    give();
    later();
    // As leave_community and join_community record it: claude-b goes from south to north.
    w.manager.events.emit(at("ActionCompleted", { action: "leaveCommunity" }, "claude-b"));
    later();
    talk();
    later();
    w.manager.events.emit(at("CommunityJoined", { communityId: "north" }, "claude-b"));
    later();
    talk();
    give();
    await w.manager.stop();

    const contact = () => runReport(w.path).split("## Contact between communities\n")[1]!;
    const counted = [
      "Cross-community conversations: 2",
      "Cross-community gifts: 1 (Atlas gave 2 bread to Theo)",
      "(a citizen that left its community still counts here with it, until it joins another)",
      "Distance between communities: closest",
    ].join("\n");
    expect(contact().startsWith(counted)).toBe(true);

    // The next start lists everybody in one group.
    const db = new Database(w.path);
    const first = db.prepare("SELECT * FROM run_segments").get() as Record<string, string>;
    const manifest = JSON.parse(first.manifest!) as { citizens: Array<{ community: string }> };
    for (const citizen of manifest.citizens) citizen.community = "north";
    db.prepare(
      "INSERT INTO run_segments (run_id, started_at, ended_at, manifest) VALUES (?, ?, ?, ?)",
    ).run(
      first.run_id,
      new Date(now + 10_000).toISOString(),
      new Date(now + 20_000).toISOString(),
      JSON.stringify(manifest),
    );
    db.close();
    expect(contact().startsWith(counted)).toBe(true);
  });

  it("says what the game and the task record show about each death, and what is unknown", async () => {
    const w = world({ SIM_RUN_ID: "demo-deaths" });
    let now = Date.parse("2026-12-22T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.unshift(() => void vi.useRealTimers());
    const then = (type: Parameters<typeof at>[0], payload: Record<string, unknown>) => {
      now += 1_500;
      vi.setSystemTime(now);
      w.manager.events.emit(at(type, payload, "claude-a"));
    };
    vi.setSystemTime(now);
    w.begin();
    then("TaskStarted", { task: "mine_stone", goal: "mine_stone", source: "llm" });
    then("CitizenBodyDied", {
      cause: "death.attack.mob",
      causeSource: "server",
      messageNames: "zombie",
      position: { x: -12.5, y: 64, z: 30.2 },
      healthBefore: 2.5,
      food: 7,
      lastHitBy: "zombie",
      lastHitMsAgo: 40,
    });
    then("TaskFailed", { task: "mine_stone", code: "CANCELLED" });
    then("CitizenBodyDied", { cause: "unknown", causeSource: "unknown" });
    await w.manager.stop();

    const report = runReport(w.path);
    expect(report).toContain("Deaths: 2 (death.attack.mob 1, unknown 1)");
    expect(report).toContain(
      "- 2026-12-22T10:00:03.000Z at -13 64 30: cause death.attack.mob (the server's message, which names zombie); " +
        "last hit by zombie, 0.0 s before; last health above zero 2.5; food 7; " +
        "doing mine_stone, started 1.5 s before by decision (model or fallback)",
    );
    expect(report).toContain(
      "- 2026-12-22T10:00:06.000Z at an unknown place: cause unknown; last hit unknown; " +
        "last health above zero unknown; food unknown; no task running, mine_stone ended 1.5 s before",
    );
  });

  it("reads what happened in one millisecond in the order it happened", async () => {
    const w = world({ SIM_RUN_ID: "demo-order" });
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.unshift(() => void vi.useRealTimers());
    vi.setSystemTime(Date.parse("2026-12-22T10:00:00.000Z"));
    w.begin();
    // Event ids are random, so an order by id gets one of these wrong almost surely.
    for (let i = 0; i < 12; i += 1) {
      w.manager.events.emit(at("TaskStarted", { task: "eat", source: "llm" }, "claude-a"));
      w.manager.events.emit(at("TaskCompleted", { task: "eat" }, "claude-a"));
      w.manager.events.emit(at("CitizenBodyDied", { cause: "unknown" }, "claude-a"));
    }
    await w.manager.stop();
    expect(runReport(w.path).match(/no task running/g)).toHaveLength(12);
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
  type Spot = {
    x: number;
    pack?: Array<{ name: string; count: number }>;
    biome?: string;
    listed?: string;
  };
  const listedBiomes = (name: string) => {
    const entry = { category: "none" };
    return { biomes: { 7: entry }, biomesByName: { "minecraft:other": {}, [name]: entry } };
  };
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
        const { x, pack = [], biome, listed } = spots[username]!;
        const bot = {
          entity: { position: { x, y: 64, z: -3.5 } },
          blockAt: () => (biome ? { biome: { name: biome } } : null),
          // As a real server fills them: numbered, with the name only on the other list.
          world: { getBiome: () => 7 },
          registry: listed ? listedBiomes(listed) : {},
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

  it("names the biome from the list the server sent", async () => {
    const path = dbPath();
    const spots = { Ada: { x: 1, listed: "minecraft:dark_forest" }, Bo: { x: 9 } };
    await (await startAt(path, spots)).stop();
    expect(runReport(path)).toContain("Ada: at 1,64,-4, dark_forest (overworld)");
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
    expect(fallback).not.toMatch(/Model calls:.*failed|brought none/);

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
      model: "gpt-6-luna",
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

  it("counts the replies of a local model that were repaired", () => {
    const w = world();
    w.begin();
    const call = {
      citizenId: "gpt-a",
      citizenName: "GPT-A",
      provider: "ollama-local",
      model: "qwen3.5:9b",
      trigger: "routine_deliberation",
      startedAt: new Date().toISOString(),
      ok: true,
    };
    w.recorder.modelCall({ ...call, id: "right" });
    expect(runReport(w.path)).not.toContain("Replies repaired");
    w.recorder.modelCall({ ...call, id: "one", repairs: ["priority"] });
    w.recorder.modelCall({ ...call, id: "both", repairs: ["priority", "reason"] });
    const said = "Replies repaired: 2 of 3 (priority out of range 2, empty reason 1)";
    expect(runReport(w.path)).toContain(said);
    expect(section(runReport(w.path), "GPT-A")).toContain(said);
    // A run recorded before repairs were counted can still be read.
    w.store.db.exec("DROP TABLE reply_repairs");
    expect(runReport(w.path)).not.toContain("Replies repaired");
  });

  it("says why a citizen got no decision, counting one kind of failure once", () => {
    const w = world();
    w.begin();
    expect(runReport(w.path)).not.toContain("Why there was no decision");
    for (const error of [
      "no answer within 45 seconds",
      "no answer within 44.5 seconds",
      "Ollama HTTP 500: stopped",
      "Ollama is not running at http://127.0.0.1:11434",
    ])
      w.manager.events.emit(at("LLMSkipped", { error }, "gpt-a"));
    expect(section(runReport(w.path), "GPT-A")).toContain(
      "Why there was no decision: 4 (no answer within # seconds 2, Ollama HTTP 500: stopped 1, " +
        "Ollama is not running at http://127.0.0.1:11434 1)",
    );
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
