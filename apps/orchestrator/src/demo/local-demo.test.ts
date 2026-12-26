import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReport } from "@civ/agent-core";
import type { MinecraftBody, MinecraftBodyOptions } from "@civ/minecraft-adapter";
import { ok, resolveFromRoot } from "@civ/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessLike } from "../signals.js";
import { parseDemoConfig } from "./config.js";
import { prepareDemo, type PrepareOptions } from "./prepare.js";
import { runDemo } from "./run-demo.js";

const example = readFileSync(resolveFromRoot("demo/demo-solo-local.example.json"), "utf8");
const paidSolo = readFileSync(resolveFromRoot("demo/demo-solo.example.json"), "utf8");

/** The owner's choice, with the full name that `ollama list` shows for a model pulled from Hugging Face. */
const HERMES = "hf.co/bartowski/NousResearch_Hermes-4-14B-GGUF:Q4_K_M";

type Raw = Record<string, unknown> & {
  spend: Record<string, unknown>;
  citizens: Array<Record<string, unknown>>;
  communities: unknown[];
};
function edited(edit: (raw: Raw) => void): string {
  const raw = JSON.parse(example) as Raw;
  edit(raw);
  return JSON.stringify(raw);
}

type Reply = { status?: number; body?: unknown; hang?: boolean };
const decision = {
  message: { content: '{"goal":"rest","priority":0.5,"reason":"It is quiet."}' },
  done_reason: "stop",
  prompt_eval_count: 900,
  eval_count: 40,
};
let dataDir: string;
let server: Server;
let host: string;
let show: Reply;
let chat: () => Reply;
let load: Reply;
let loads: number;
let chats: number;
let open: number;
let mostOpen: number;
let fetched: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "civ-local-"));
  show = { body: { model_info: { "qwen3.context_length": 40_960 } } };
  chat = () => ({ body: decision });
  load = { body: { done: true, done_reason: "load" } };
  loads = chats = open = mostOpen = 0;
  // Nothing in a local run may reach for the network the paid providers use.
  fetched = vi.fn(async () => Promise.reject(new Error("no network in this test")));
  vi.stubGlobal("fetch", fetched);
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString()));
    request.on("end", () => {
      if (request.url === "/api/version") return response.end('{"version":"0.40.26"}');
      const loading = text.includes('"messages":[]');
      const asked = request.url === "/api/chat" && !loading;
      if (loading) loads += 1;
      if (asked) {
        chats += 1;
        mostOpen = Math.max(mostOpen, (open += 1));
        response.on("close", () => (open -= 1));
      }
      const { status = 200, body, hang } = asked ? chat() : loading ? load : show;
      if (!hang) response.writeHead(status).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
});

class FakeProcess extends EventEmitter implements ProcessLike {
  exitCode: number | string | null | undefined;
  private done!: (code: number) => void;
  readonly exited = new Promise<number>((resolve) => (this.done = resolve));
  exit(code?: number): void {
    this.done(code ?? 0);
  }
}

function launch(timeoutMs = 45_000, address = host) {
  let observed = 0;
  let connects = 0;
  const bodyFactory = ({ username }: MinecraftBodyOptions) => {
    const body = {
      connected: false,
      isDeceased: () => false,
      connect: async () => {
        connects += 1;
        body.connected = true;
        return ok({ username }, 0);
      },
      observe: () => {
        observed += 1;
        return {
          username,
          connected: true,
          spawned: true,
          health: 20,
          food: 20,
          inventory: [],
          players: [],
          nearby: [],
        };
      },
      lookAround: () => undefined,
      getBot: () => undefined,
      inventory: () => [],
      reconnectAttempts: () => 0,
      disconnect: async () => void (body.connected = false),
    };
    return body as unknown as MinecraftBody;
  };
  const proc = new FakeProcess();
  const lines: string[] = [];
  const options: PrepareOptions = {
    demo: parseDemoConfig(
      edited((r) => {
        Object.assign(r, { runMinutes: 0.1, decisionCooldownSeconds: 1 });
        Object.assign(r.citizens[0]!, { host: address, timeoutMs });
      }),
    ),
    env: { SIM_TICK_MS: "100" },
    paidApproval: undefined,
    dataDir,
    bodyFactory,
  };
  const running = runDemo({
    ...options,
    proc,
    logger: {
      log: (m) => void lines.push(m),
      error: (...a) => void lines.push(a.map(String).join(" ")),
    },
    ensurePaper: async () => ({
      ready: true,
      spawned: false,
      keptRunning: false,
      stop: async () => undefined,
    }),
    startDashboard: async () => ({ url: "test", close: async () => undefined }),
  });
  return { proc, lines, running, observed: () => observed, connects: () => connects };
}

describe("the free solo file", () => {
  it("is the paid solo run with a local model: same length, pace and request limit, $0", () => {
    const demo = parseDemoConfig(example);
    const paid = parseDemoConfig(paidSolo);
    expect(demo.local).toMatchObject({ model: HERMES, host: "http://127.0.0.1:11434" });
    expect(demo.citizens).toEqual([]);
    expect(demo.runMinutes).toBe(paid.runMinutes);
    expect(demo.decisionCooldownSeconds).toBe(paid.decisionCooldownSeconds);
    expect(demo.spend.maxRequestsPerRun).toBe(paid.spend.maxRequestsPerRun);
    expect(demo.local!.maxInputTokens).toBe(paid.citizens[0]!.maxInputTokens);
    expect(demo.local!.citizenId).toBe(paid.citizens[0]!.citizenId);
  });

  it.each<[string, (raw: Raw) => void, RegExp]>([
    [
      "a paid approval",
      (r) =>
        (r.paidRequests = {
          ownerApprovalReference: "x",
          maxRequests: 1,
          expiresAt: "2999-01-01T00:00:00Z",
        }),
      /must stay null/,
    ],
    ["money to spend", (r) => (r.spend.spendAllowanceUsd = 0.25), /must be 0/],
    [
      "a paid citizen beside it",
      (r) => r.citizens.push((JSON.parse(paidSolo) as Raw).citizens[0]!),
      /no other citizen/,
    ],
    ["a key", (r) => (r.citizens[0]!.credential = { env: "DEMO_KEY_ATLAS" }), /credential/],
    ["a fallback", (r) => (r.citizens[0]!.fallback = { kind: "heuristic" }), /fallback/],
    ["another computer", (r) => (r.citizens[0]!.host = "https://ollama.com"), /must be this PC/],
    ["a hosted model", (r) => (r.citizens[0]!.model = "gpt-oss:120b-cloud"), /hosted by Ollama/],
    ["a community", (r) => r.communities.push({ id: "a", memberIds: ["x"] }), /no communities/],
  ])("refuses %s", (_name, edit, message) => {
    expect(() => parseDemoConfig(edited(edit))).toThrow(message);
  });

  it("accepts qwen3.5:9b, the fallback", () => {
    const text = edited((r) => (r.citizens[0]!.model = "qwen3.5:9b"));
    expect(parseDemoConfig(text).local?.model).toBe("qwen3.5:9b");
  });

  it("cannot be continued as a paid run, or a paid run as a free one", async () => {
    const paid = parseDemoConfig(paidSolo.replace("solo-1", "solo-free-1"));
    const shared = { dataDir, env: { DEMO_KEY_ATLAS: "sk-ant-api03-synthetic" } };
    const asPaid: PrepareOptions = {
      ...shared,
      demo: paid,
      paidApproval: undefined,
      fetchImpl: fetched as unknown as typeof fetch,
      claudeTransports: () => () => ({ create: async () => ({}) }),
    };
    const local = prepareDemo({
      ...shared,
      demo: parseDemoConfig(example),
      paidApproval: undefined,
    });
    await local.manager.stop();
    local.release();
    expect(() => prepareDemo(asPaid)).toThrow(/refusing to continue as claude/);
  });
});

describe("a free solo run", () => {
  it("decides, stops at its time limit and reports $0 with the real number of requests", async () => {
    const { proc, lines, running } = launch();
    await running;
    expect(await proc.exited).toBe(0);
    // A request cancelled by the stop has left, but the server may read it a moment after the run ended.
    const used = Number(/"requestsUsed":(\d+)/.exec(lines.join("\n"))?.[1]);
    await vi.waitFor(() => expect(chats).toBe(used));
    expect(chats).toBeGreaterThan(1);
    expect(loads).toBe(1);
    expect(fetched).not.toHaveBeenCalled();
    const said = lines.join("\n");
    expect(said).toContain(`Free local run: ${HERMES} on this PC`);
    expect(said).toContain("run length reached");
    expect(said).toMatch(
      new RegExp(`Model accounting: .*"requestsUsed":${chats},.*"spendUsd":0[,}]`),
    );
    const report = runReport(join(dataDir, "solo-free-1", "civilization.sqlite"));
    expect(report).toContain(`Model: ollama ${HERMES}, none (local, free)`);
    expect(report).toContain("Cost: $0 (a local model on this PC; nothing is billed)");
    expect(report).toContain(`Model calls: ${chats} (`);
  }, 30_000);

  it("keeps Atlas running with a model that never answers, one request at a time", async () => {
    chat = () => ({ hang: true });
    const { proc, lines, running, observed } = launch(1_500);
    await running;
    const before = observed();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(observed()).toBeGreaterThan(before + 3);
    expect(await proc.exited).toBe(0);
    expect(chats).toBeGreaterThan(1);
    expect(chats).toBeLessThan(6);
    expect(mostOpen).toBe(1);
    const why = lines.filter((line) => line.startsWith("Atlas got no decision"));
    expect(why[0]).toContain("no answer within 1.5 seconds");
    const report = runReport(join(dataDir, "solo-free-1", "civilization.sqlite"));
    expect(report).toMatch(/; \d+ request\(s\) brought none/);
    expect(report).toMatch(
      /Why there was no decision: \d+ \(the local model gave no answer within #/,
    );
  }, 30_000);

  it("connects nobody when the model is missing or Ollama is not running", async () => {
    show = { status: 404, body: { error: "model not found" } };
    const missing = launch();
    await expect(missing.running).rejects.toThrow(`no local model '${HERMES}'`);
    show = { body: { model_info: { "qwen3.context_length": 40_960 } } };
    load = { status: 500, body: { error: "not enough memory" } };
    const full = launch();
    await expect(full.running).rejects.toThrow(/not enough memory/);
    const stopped = launch(1_000, "http://127.0.0.1:1");
    await expect(stopped.running).rejects.toThrow(/Ollama is not running/);
    expect(missing.connects() + full.connects() + stopped.connects()).toBe(0);
  });
});
