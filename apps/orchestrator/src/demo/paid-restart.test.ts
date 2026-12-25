import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
import { resolveFromRoot } from "@civ/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDemoConfig } from "./config.js";
import { prepareDemo, type PreparedDemo } from "./prepare.js";

/** The paid solo run, stopped and started again. The provider is a fake; no real key or network is used. */
const raw = JSON.parse(
  readFileSync(resolveFromRoot("demo/demo-solo.example.json"), "utf8"),
) as Record<string, unknown>;
const ATLAS = "citizen_atlas";
const CAP_USD = 0.25;

type Saved = Record<string, Record<string, unknown> & { account: Record<string, unknown> }>;

let dataDir: string;
let clock: number;
let sent: number;
let reply: (signal?: AbortSignal | null) => Promise<Response>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "civ-restart-"));
  clock = Date.parse("2027-01-01T00:00:00Z");
  sent = 0;
  reply = async () => answered();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("REAL NETWORK ATTEMPT");
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dataDir, { recursive: true, force: true });
});

const answered = (inputTokens = 2_000, outputTokens = 200) =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"goal":"explore","priority":0.5,"reason":"look"}' }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });

type Limits = { runId?: string; approval?: string; maxRequests?: number; perRun?: number };

function demoFile(over: Limits): string {
  const { runId = "solo-1", maxRequests = 40, perRun = 40 } = over;
  const file = structuredClone(raw) as {
    spend: Record<string, unknown>;
    citizens: Array<{ limits: Record<string, unknown> }>;
  };
  file.spend.maxRequestsPerRun = perRun;
  file.citizens[0]!.limits.maxRequests = perRun;
  return JSON.stringify({
    ...file,
    runId,
    paidRequests: {
      ownerApprovalReference: "test",
      maxRequests,
      expiresAt: "2999-01-01T00:00:00Z",
    },
  });
}

function launch(over: Limits = {}) {
  return prepareDemo({
    env: { DEMO_KEY_ATLAS: "sk-ant-api03-synthetic" },
    demo: parseDemoConfig(demoFile(over)),
    paidApproval: over.approval ?? over.runId ?? "solo-1",
    dataDir,
    now: () => new Date(clock),
    claudeTransports: (gate) =>
      liveClaudeTransportFactory(gate, async (_url, init) => {
        sent += 1;
        return reply(init?.signal);
      }),
  });
}
const sessions = (runId = "solo-1") => join(dataDir, runId, "sessions.json");
const decide = (run: PreparedDemo) =>
  run.registry.providerFor(ATLAS).decide({
    citizenName: "Atlas",
    inventory: [],
    settlementNeeds: [],
    memories: [],
    nearbyCitizens: [],
  });
async function stop(run: PreparedDemo) {
  await run.manager.stop();
  run.release();
}
const spending = (run: PreparedDemo) => {
  const { experiment } = run.registry.accounting();
  if (!("heldUsd" in experiment)) throw new Error("this is not a paid run");
  return experiment as Record<"requestsUsed" | "spendUsd" | "heldUsd", number>;
};

/** One request, and the program dies before the answer: only what was on disk while it was out is left. */
async function killedMidRequest(run: PreparedDemo) {
  let onDisk = "";
  reply = async () => {
    onDisk = readFileSync(sessions(), "utf8");
    return answered();
  };
  await decide(run).catch(() => undefined);
  await stop(run);
  if (onDisk) writeFileSync(sessions(), onDisk);
  return onDisk !== "";
}

describe("a paid run that is started again", () => {
  it("continues requests, cost and the end time after a normal stop", async () => {
    const first = launch();
    expect(first.beginClock()).toBe(20 * 60_000);
    await decide(first);
    const before = spending(first);
    expect(before.spendUsd).toBeGreaterThan(0);
    await stop(first);

    clock += 5 * 60_000;
    const second = launch();
    expect(spending(second)).toMatchObject({ requestsUsed: 1, spendUsd: before.spendUsd });
    expect(second.beginClock()).toBe(15 * 60_000);
    await stop(second);

    clock += 15 * 60_000;
    expect(() => launch()).toThrow(/already ended/);
    expect(sent).toBe(1);
  });

  it("keeps a request as possibly billed when it is stopped while waiting for the answer", async () => {
    reply = (signal) =>
      new Promise((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError"))),
      );
    const first = launch();
    const asked = decide(first).catch(() => undefined);
    await vi.waitFor(() => expect(sent).toBe(1));
    await stop(first);
    await asked;
    const second = launch();
    expect(spending(second).requestsUsed).toBe(1);
    expect(spending(second).heldUsd).toBeGreaterThan(0);
    await stop(second);
  });

  it("keeps that request when the whole program is killed", async () => {
    const program = `
      import { prepareDemo } from "./src/demo/prepare.ts";
      import { parseDemoConfig } from "./src/demo/config.ts";
      import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
      const [demo, dataDir] = process.argv.slice(1);
      const run = prepareDemo({
        demo: parseDemoConfig(demo),
        env: { DEMO_KEY_ATLAS: "sk-ant-api03-synthetic" },
        paidApproval: "solo-1",
        dataDir,
        claudeTransports: (gate) => liveClaudeTransportFactory(gate, () => {
          console.log("SENT");
          return new Promise(() => setInterval(() => {}, 1000));
        }),
      });
      run.beginClock();
      await run.registry.providerFor("citizen_atlas").decide({
        citizenName: "Atlas", inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [],
      });`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", program, demoFile({}), dataDir],
      { cwd: resolveFromRoot("apps/orchestrator"), stdio: ["ignore", "pipe", "inherit"] },
    );
    const gone = new Promise((resolve) => child.once("exit", resolve));
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString()));
    await vi.waitFor(() => expect(said).toContain("SENT"), 40_000);
    child.kill("SIGKILL");
    await gone;
    clock = Date.now() + 60_000;
    expect(() => launch({ maxRequests: 1 })).toThrow(/used up/);
    const again = launch();
    expect(spending(again).requestsUsed).toBe(1);
    expect(spending(again).heldUsd).toBeGreaterThan(0);
    expect(again.beginClock()).toBeLessThan(19.1 * 60_000);
    await stop(again);
  }, 60_000);

  it("never lets the cap be passed, however often it is killed in the middle of a request", async () => {
    let most = 0;
    let launches = 0;
    for (; launches < 500; launches += 1) {
      const run = launch({ maxRequests: 10_000, perRun: 10_000 });
      const { heldUsd } = spending(run);
      expect(heldUsd).toBeGreaterThanOrEqual(most);
      most = heldUsd;
      if (!(await killedMidRequest(run))) break;
    }
    expect(launches).toBeGreaterThan(10);
    expect(launches).toBeLessThan(500);
    expect(sent).toBe(launches);
    expect(most).toBeLessThanOrEqual(CAP_USD);
  }, 60_000);

  it("counts requests that were killed against the approved number", async () => {
    for (let i = 0; i < 2; i += 1)
      expect(await killedMidRequest(launch({ maxRequests: 2 }))).toBe(true);
    expect(() => launch({ maxRequests: 2 })).toThrow(/used up/);
    expect(sent).toBe(2);
  });

  it("starts a new name with its own cap, only when that name is approved", async () => {
    const first = launch();
    await decide(first);
    await stop(first);
    expect(() => launch({ runId: "solo-2", approval: "solo-1" })).toThrow();
    const other = launch({ runId: "solo-2" });
    expect(spending(other)).toMatchObject({ requestsUsed: 0, spendUsd: 0 });
    await stop(other);
    const again = launch();
    expect(spending(again).requestsUsed).toBe(1);
    await stop(again);
  });
});

describe("a damaged record of a paid run", () => {
  /** The message must say what is wrong and what to do, never a raw parser or database error. */
  function expectPlainRefusal(what: RegExp) {
    let message = "";
    try {
      launch({ maxRequests: 5 });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^run 'solo-1' cannot continue: /);
    expect(message).toMatch(what);
    expect(message).toMatch(/so (its spending|the time it has left) is unknown/);
    expect(message).toMatch(/Console/);
    expect(message).toMatch(/Keep the folder .*solo-1/);
    expect(message).toMatch(/new runId.*own approval.*own spending cap/);
    expect(message).not.toMatch(/JSON at position|Unexpected|SQLITE|not a database/);
  }

  it.each([
    ["unreadable", "json_set(value, '$.endsAt', 'x')"],
    ["missing", "json_remove(value, '$.endsAt')"],
    ["missing with the start", "json_remove(value, '$.endsAt', '$.startedAt')"],
    ["empty", "json_set(value, '$.endsAt', null)"],
  ])("gives no extra time when the end time is %s", async (_name, sql) => {
    const run = launch();
    run.beginClock();
    run.manager.store.db.exec(`UPDATE sim_meta SET value = ${sql} WHERE key = 'demo_run'`);
    await stop(run);
    expectPlainRefusal(/end time/);
  });

  it("still gives the full time to a run whose clock never started", async () => {
    await stop(launch());
    const run = launch();
    expect(run.beginClock()).toBe(20 * 60_000);
    await stop(run);
  });

  it.each(["{", "null", "[]", "{}"])("explains a run record that reads %s", async (value) => {
    const run = launch();
    run.manager.store.setMeta("demo_run", value);
    await stop(run);
    expectPlainRefusal(/civilization\.sqlite/);
  });

  it.each<[string, (bytes: Buffer) => Buffer]>([
    ["is not a database", () => Buffer.from("not a database ".repeat(500))],
    ["is cut short", (bytes) => bytes.subarray(0, 6_000)],
    [
      "has garbled pages",
      (bytes) => Buffer.concat([bytes.subarray(0, 100), bytes.subarray(100).fill(7)]),
    ],
  ])("explains a database that %s, and leaves it alone", async (_name, damage) => {
    await killedMidRequest(launch());
    const path = join(dataDir, "solo-1", "civilization.sqlite");
    for (const end of ["-wal", "-shm"]) rmSync(path + end, { force: true });
    const damaged = damage(readFileSync(path));
    writeFileSync(path, damaged);
    expectPlainRefusal(/civilization\.sqlite/);
    expect(readFileSync(path).equals(damaged)).toBe(true);
    expect(sent).toBe(1);
  });

  it.each(["sessions.json", "civilization.sqlite"])(
    "stops the launch when %s is gone",
    async (file) => {
      await killedMidRequest(launch());
      for (const end of ["", "-wal", "-shm"])
        rmSync(join(dataDir, "solo-1", file + end), { force: true });
      expectPlainRefusal(/sessions\.json/);
      expect(sent).toBe(1);
    },
  );

  async function damagedBy(edit: (text: string) => string) {
    const run = launch({ maxRequests: 1 });
    await killedMidRequest(run);
    writeFileSync(sessions(), edit(readFileSync(sessions(), "utf8")));
  }
  const atlas = (edit: (record: Saved[string]) => void) => (text: string) => {
    const all = JSON.parse(text) as Saved;
    edit(all[ATLAS]!);
    return JSON.stringify(all);
  };

  it.each<[string, (text: string) => string]>([
    ["empty", () => ""],
    ["cut short", (text) => text.slice(0, text.length / 2)],
    ["full of zeros", (text) => "\0".repeat(text.length)],
    ["null", () => "null"],
    ["a list", () => "[]"],
    ["without the account", atlas((r) => void delete (r as Record<string, unknown>).account)],
    ...[
      "requests",
      "retries",
      "refused",
      "inputTokens",
      "outputTokens",
      "estimatedSpendUsd",
      "unverifiedHoldUsd",
      "reservedUsd",
    ].flatMap((field): Array<[string, (text: string) => string]> => [
      [`without ${field}`, atlas((r) => void delete r.account[field])],
      [`with ${field} null`, atlas((r) => void (r.account[field] = null))],
      [`with ${field} as text`, atlas((r) => void (r.account[field] = "0"))],
      [`with ${field} below zero`, atlas((r) => void (r.account[field] = -1))],
    ]),
    ["without the approved count", atlas((r) => void delete r.paidRequestsTaken)],
    ["with the approved count below zero", atlas((r) => void (r.paidRequestsTaken = -1))],
    ["with the approved count as text", atlas((r) => void (r.paidRequestsTaken = "1"))],
    ["with a stop reason that is not text", atlas((r) => void (r.experimentClosedReason = 1))],
    ["with the approved count null", atlas((r) => void (r.paidRequestsTaken = null))],
  ])("stops the launch when it is %s", async (_name, edit) => {
    await damagedBy(edit);
    expectPlainRefusal(/./);
    expect(sent).toBe(1);
  });
});
