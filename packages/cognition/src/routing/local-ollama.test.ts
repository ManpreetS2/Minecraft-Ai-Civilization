import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BLOCK_GROUPS, VIEW_PARTS } from "@civ/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudDecisionRecord, SentPrompt } from "../decision-record.js";
import type { CognitionPrompt } from "../schema.js";
import { createInMemoryCitizenSessionStore, type CitizenSessionStore } from "./citizen-registry.js";
import {
  checkLocalModel,
  loadLocalModel,
  localCitizenSchema,
  LocalModelRouter,
  type LocalCitizenAssignment,
} from "./local-ollama.js";

type Sent = { path: string; body: Record<string, unknown> };
type Answer = { status?: number; body?: unknown; raw?: string; hang?: boolean; half?: boolean };

const good = {
  goal: "gather_wood",
  priority: 0.7,
  reason: "I have no wood.",
  targetCitizenId: null,
  targetResource: null,
  targetCount: null,
  communication: null,
};
const chat = (content: unknown, over: object = {}): Answer => ({
  body: {
    message: { role: "assistant", content: JSON.stringify(content) },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 900,
    eval_count: 40,
    ...over,
  },
});
const shown = (over: object = {}): Answer => ({
  body: { model_info: { "qwen35.context_length": 262_144 }, ...over },
});

/** Stands in for Ollama on this PC. */
let server: Server;
let host: string;
let sent: Sent[];
let dropped: number;
let version: unknown;
let answer: (sent: Sent) => Answer;
beforeEach(async () => {
  sent = [];
  dropped = 0;
  version = "0.40.26";
  answer = ({ path }) => (path === "/api/show" ? shown() : chat(good));
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString()));
    request.on("end", () => {
      if (request.url === "/api/version") return response.end(JSON.stringify({ version }));
      const call = { path: request.url!, body: JSON.parse(text) as Record<string, unknown> };
      sent.push(call);
      const { status = 200, body, raw, hang, half } = answer(call);
      response.on("close", () => (dropped += response.writableFinished ? 0 : 1));
      if (half) response.write('{"message":');
      else if (!hang) response.writeHead(status).end(raw ?? JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const atlas = (over: Partial<LocalCitizenAssignment> = {}): LocalCitizenAssignment => ({
  citizenId: "citizen_atlas",
  citizenName: "Atlas",
  family: "ollama",
  model: "qwen3.5:9b",
  host,
  timeoutMs: 5_000,
  maxInputTokens: 16_000,
  maxOutputTokens: 512,
  ...over,
});

const prompt: CognitionPrompt = {
  citizenName: "Atlas",
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
};

function router(
  over: Partial<LocalCitizenAssignment> = {},
  store: CitizenSessionStore = createInMemoryCitizenSessionStore(),
  maxRequests = 40,
) {
  const made = new LocalModelRouter({
    runId: "local-1",
    assignment: atlas(over),
    maxRequests,
    store,
  });
  const calls: CloudDecisionRecord[] = [];
  const prompts: SentPrompt[] = [];
  made.onModelCall((call) => calls.push(call));
  made.onPrompt({ sending: (p) => prompts.push(p), notSent: () => undefined });
  return { made, calls, prompts, atlas: made.providerFor("citizen_atlas") };
}

describe("the address and the model name", () => {
  it.each([
    "http://127.0.0.1:11434",
    "http://localhost:11434/",
    "http://[::1]:11434",
    "http://127.0.0.1",
  ])("accepts %s", (address) => {
    expect(localCitizenSchema.parse(atlas({ host: address })).host).toBe(address);
  });

  it.each([
    "https://ollama.com",
    "http://ollama.com",
    "http://192.168.1.20:11434",
    "http://0.0.0.0:11434",
    "http://127.0.0.1.example.com:11434",
    "http://127.0.0.1:11434@ollama.com",
    "http://me:secret@127.0.0.1:11434",
    "http://127.0.0.1:11434/proxy",
    "http://127.0.0.1:11434?to=ollama.com",
    "https://127.0.0.1:11434",
    "127.0.0.1:11434",
    "",
  ])("refuses the address '%s'", (address) => {
    expect(() => router({ host: address })).toThrow(/must be this PC/);
  });

  it.each(["gpt-oss:120b-cloud", "glm-5:cloud", "GLM-5:Cloud", "me/thing:9B-CLOUD", "my-cloud"])(
    "refuses the hosted model '%s'",
    (model) => {
      expect(() => router({ model })).toThrow(/hosted by Ollama/);
    },
  );

  it.each(["", "a:b:cloud ", "qwen3.5:9b:local", "qwen3.5:local", "qwen 3", "glm:cloud:local"])(
    "refuses the name '%s'",
    (model) => {
      expect(() => router({ model })).toThrow(/plain Ollama model name/);
    },
  );
});

describe("a model pulled from Hugging Face", () => {
  const model = "hf.co/bartowski/NousResearch_Hermes-4-14B-GGUF:Q4_K_M";

  it("is checked and asked as a local model, with thinking off", async () => {
    answer = ({ path }) =>
      path === "/api/show"
        ? { body: { model_info: { "qwen3.context_length": 40_960 } } }
        : chat(good);
    await checkLocalModel(atlas({ model }));
    const { atlas: session, calls } = router({ model });
    expect((await session.decide(prompt)).goal).toBe("gather_wood");
    expect(sent.map(({ path, body }) => [path, body.model])).toEqual([
      ["/api/show", `${model}:local`],
      ["/api/chat", `${model}:local`],
    ]);
    expect(sent[1]!.body).toMatchObject({ think: false, options: { num_ctx: 16_512 } });
    expect(calls).toMatchObject([{ ok: true, model, estimatedCostUsd: 0 }]);
  });

  it("is refused when Ollama says it runs elsewhere", async () => {
    answer = () => shown({ remote_host: "https://ollama.com:443" });
    await expect(checkLocalModel(atlas({ model }))).rejects.toThrow(/runs on another computer/);
  });

  it.each([
    ["hf.co/bartowski/thing:cloud", /hosted by Ollama/],
    ["hf.co/bartowski/thing:Q4_K_M-cloud", /hosted by Ollama/],
    [`${model}:local`, /plain Ollama model name/],
    [`https://${model}`, /plain Ollama model name/],
  ])("does not let '%s' through", (name, why) => {
    expect(() => router({ model: name })).toThrow(why);
  });
});

describe("the check before a run", () => {
  it("passes for a model on this PC, asking for the local one by name", async () => {
    await checkLocalModel(atlas());
    expect(sent).toEqual([{ path: "/api/show", body: { model: "qwen3.5:9b:local" } }]);
  });

  it.each<[string, Answer, RegExp]>([
    ["the model is missing", { status: 404, body: { error: "not found" } }, /no local model/],
    ["it is hosted", shown({ remote_host: "https://ollama.com:443" }), /runs on another computer/],
    ["Ollama is too old", { status: 400, body: { error: "invalid model name" } }, /0\.32 or newer/],
    [
      "the model holds less than the prompt needs",
      { body: { model_info: { "tiny.context_length": 8192 } } },
      /holds 8192 tokens, but this run asks 16512/,
    ],
    ["its size is unknown", { body: {} }, /does not say how much/],
    ["it is another program", { raw: "<html>" }, /not JSON/],
  ])("says so when %s", async (_name, reply, message) => {
    answer = () => reply;
    await expect(checkLocalModel(atlas())).rejects.toThrow(message);
  });

  it.each(["0.17.7", "0.20.0", "0.31.9", "0.31.9-rc1"])("refuses Ollama %s", async (old) => {
    version = old;
    await expect(checkLocalModel(atlas())).rejects.toThrow(
      `Ollama ${old} is too old; update it to 0.32 or newer`,
    );
    expect(sent).toEqual([]);
  });

  it.each(["0.32.0", "0.32.0-rc1", "0.40.26", "1.0.0", "0.0.0", "0.32", "0.40", "0.40-rc1", "1.0"])(
    "accepts Ollama %s",
    async (ok) => {
      version = ok;
      await checkLocalModel(atlas());
    },
  );

  it("refuses a program that does not say it is Ollama", async () => {
    version = undefined;
    await expect(checkLocalModel(atlas())).rejects.toThrow(/does not say which version/);
  });

  it("says so when Ollama is not running", async () => {
    await expect(checkLocalModel(atlas({ host: "http://127.0.0.1:1" }))).rejects.toThrow(
      "Ollama is not running at http://127.0.0.1:1",
    );
  });

  it("gives up on an Ollama that never answers", async () => {
    answer = () => ({ hang: true });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
    await expect(checkLocalModel(atlas())).rejects.toThrow(/did not answer within 10 seconds/);
    spy.mockRestore();
  });
});

describe("loading the model before a run", () => {
  it("asks Ollama to load it with the room the run needs, and for no answer", async () => {
    answer = () => ({ body: { done: true, done_reason: "load" } });
    await loadLocalModel(atlas());
    await router()
      .atlas.decide(prompt)
      .catch(() => undefined);
    const [load, decision] = sent;
    expect(load).toMatchObject({
      path: "/api/chat",
      body: { model: "qwen3.5:9b:local", messages: [], stream: false },
    });
    // Another room size would make Ollama load the model a second time.
    expect(load!.body.options).toEqual(decision!.body.options);
  });

  it.each<[string, Answer, RegExp]>([
    [
      "it does not fit",
      { status: 500, body: { error: "model requires more system memory" } },
      /requires more system memory/,
    ],
    ["it is hosted", { body: { remote_model: "x" } }, /runs on another computer/],
  ])("stops when %s", async (_name, reply, message) => {
    answer = () => reply;
    await expect(loadLocalModel(atlas())).rejects.toThrow(message);
  });

  it("waits longer than for an answer, but not for ever", async () => {
    answer = () => ({ hang: true });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
    await expect(loadLocalModel(atlas())).rejects.toThrow(/did not load .* within 5 minutes/);
    expect(spy).toHaveBeenCalledWith(300_000);
    spy.mockRestore();
  });
});

describe("a decision", () => {
  it("says so when Ollama stops while it answers", async () => {
    const { atlas: session, calls } = router();
    answer = () => {
      setImmediate(() => server.closeAllConnections());
      return { hang: true };
    };
    await expect(session.decide(prompt)).rejects.toThrow(
      "Ollama closed the connection before it answered; it may have stopped",
    );
    expect(calls).toMatchObject([{ ok: false }]);
    expect(calls[0]!.notSent).toBeUndefined();
  });

  it("says so when Ollama stops in the middle of its reply", async () => {
    const { atlas: session, calls } = router();
    answer = () => {
      setTimeout(() => server.closeAllConnections(), 50);
      return { half: true };
    };
    const message = "Ollama closed the connection before it answered; it may have stopped";
    await expect(session.decide(prompt)).rejects.toThrow(message);
    expect(calls).toMatchObject([{ ok: false, failureReason: message }]);
  });

  it("calls half a reply that never ends too slow, not stopped", async () => {
    answer = () => ({ half: true });
    await expect(router({ timeoutMs: 100 }).atlas.decide(prompt)).rejects.toThrow(
      /gave no answer within 0.1 seconds/,
    );
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
    await expect(loadLocalModel(atlas())).rejects.toThrow(/did not load .* within 5 minutes/);
    spy.mockRestore();
  });

  it("does not blame the version for a prompt that is too long", async () => {
    answer = () => ({ status: 400, body: { error: "exceeds the context" } });
    await expect(router().atlas.decide(prompt)).rejects.toThrow(/exceeds the context$/);
  });

  it("names the part of the reply that is wrong, and not what the model wrote", async () => {
    answer = () => chat({ ...good, goal: "fly" });
    await expect(router().atlas.decide(prompt)).rejects.toThrow(/validation \(goal\)$/);
  });

  it("is asked with the choices, forbids cutting and cloud use, and costs $0", async () => {
    const { made, calls, prompts, atlas: session } = router();
    expect((await session.decide(prompt)).goal).toBe("gather_wood");
    const { path, body } = sent[0]!;
    expect(path).toBe("/api/chat");
    expect(body).toMatchObject({
      model: "qwen3.5:9b:local",
      stream: false,
      think: false,
      truncate: false,
      shift: false,
      options: { num_ctx: 16_512, num_predict: 512 },
    });
    const [system, user] = body.messages as Array<{ content: string }>;
    // Ollama does not show the model the reply format, so the prompt has to.
    expect(system!.content).toContain(JSON.stringify(body.format));
    expect(system!.content).toContain("rest: do nothing.");
    expect(system!.content + user!.content).not.toMatch(/communit|non-member/i);
    expect(prompts).toMatchObject([{ system: system!.content, user: user!.content }]);
    expect(calls).toMatchObject([
      { ok: true, estimatedCostUsd: 0, inputTokens: 900, outputTokens: 40, model: "qwen3.5:9b" },
    ]);
    expect(made.accounting()).toMatchObject({
      experiment: { requestsUsed: 1, spendUsd: 0 },
      citizens: { citizen_atlas: { requests: 1, inputTokens: 900, estimatedSpendUsd: 0 } },
    });
  });

  it("never uses fetch, so a proxy or a fake fetch cannot see it", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await router().atlas.decide(prompt);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("follows no redirect", async () => {
    answer = () => ({ status: 307, body: {} });
    await expect(router().atlas.decide(prompt)).rejects.toThrow("Ollama HTTP 307");
    expect(sent).toHaveLength(1);
  });

  it.each<[string, Answer, RegExp]>([
    ["no JSON", { body: { message: { content: "I would gather wood" } } }, /No JSON object/],
    ["broken JSON", { body: { message: { content: '{"goal": }' } } }, /Garbage JSON/],
    ["an unknown goal", chat({ ...good, goal: "fly" }), /failed decision validation/],
    ["no message", { body: {} }, /No JSON object/],
    ["a reply that is not JSON", { raw: "oops" }, /not JSON/],
    ["a reply cut off", chat(good, { done_reason: "length" }), /cut off/],
    [
      "a prompt too long for Ollama",
      { status: 400, body: { error: "exceeds the context" } },
      /exceeds/,
    ],
  ])("fails once, without another request, on %s", async (_name, reply, message) => {
    answer = () => reply;
    const { made, calls, atlas: session } = router();
    await expect(session.decide(prompt)).rejects.toThrow(message);
    expect(sent).toHaveLength(1);
    expect(calls).toMatchObject([{ ok: false, estimatedCostUsd: 0 }]);
    expect(calls[0]!.notSent).toBeUndefined();
    expect(made.accounting().experiment.requestsUsed).toBe(1);
    answer = () => chat(good);
    expect((await session.decide(prompt)).goal).toBe("gather_wood");
  });

  it("asks nothing more once Ollama says the model is hosted", async () => {
    answer = () => chat(good, { remote_host: "https://ollama.com:443" });
    const { atlas: session } = router();
    await expect(session.decide(prompt)).rejects.toThrow(/another computer/);
    await expect(session.decide(prompt)).rejects.toThrow(/another computer/);
    expect(sent).toHaveLength(1);
  });

  it("drops a slow answer at the time limit and allows one request at a time", async () => {
    answer = () => ({ hang: true });
    const { atlas: session } = router({ timeoutMs: 300 });
    const slow = session.decide(prompt);
    await expect(session.decide(prompt)).rejects.toThrow(/already has a decision in flight/);
    await expect(slow).rejects.toThrow("no answer within 0.3 seconds");
    // The closed connection is what makes Ollama stop working on it.
    await vi.waitFor(() => expect(dropped).toBe(1));
    expect(sent).toHaveLength(1);
    answer = () => chat(good);
    expect((await session.decide(prompt)).goal).toBe("gather_wood");
  });

  it("drops the request when the citizen dies or the run stops", async () => {
    answer = () => ({ hang: true });
    const { made, atlas: session } = router();
    const first = session.decide(prompt);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    session.cancel();
    await expect(first).rejects.toThrow(/cancelled/);
    const second = session.decide(prompt);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    made.closeAll();
    await expect(second).rejects.toThrow(/cancelled/);
    await expect(session.decide(prompt)).rejects.toThrow(/closed/);
    expect(sent).toHaveLength(2);
  });

  it("does not count a request that was dropped before it left", async () => {
    const store = createInMemoryCitizenSessionStore();
    const { made, calls, atlas: session } = router({}, store);
    const unsent: string[] = [];
    // The run stops in the same moment: the request exists, but its connection is not open yet.
    made.onPrompt({
      sending: () => queueMicrotask(() => session.cancel()),
      notSent: ({ id }) => unsent.push(id),
    });
    await expect(session.decide(prompt)).rejects.toThrow(/cancelled/);
    // Time for the server to read it, had it been sent.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toHaveLength(0);
    expect(made.accounting().experiment.requestsUsed).toBe(0);
    expect(store.load("citizen_atlas")!.account.requests).toBe(0);
    expect(calls).toMatchObject([{ ok: false, notSent: true, id: unsent[0] }]);
  });

  it("still counts a request that was cancelled after it had left", async () => {
    answer = () => ({ hang: true });
    const store = createInMemoryCitizenSessionStore();
    const { made, calls, atlas: session } = router({}, store);
    const unsent: string[] = [];
    made.onPrompt({ sending: () => undefined, notSent: ({ id }) => unsent.push(id) });
    const asked = session.decide(prompt);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    session.cancel();
    await expect(asked).rejects.toThrow(/cancelled/);
    expect(made.accounting().experiment.requestsUsed).toBe(1);
    expect(store.load("citizen_atlas")!.account.requests).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ ok: false });
    expect(calls[0]!.notSent).toBeUndefined();
    expect(unsent).toEqual([]);
  });

  it("counts requests across a restart and stops at the limit", async () => {
    const store = createInMemoryCitizenSessionStore();
    await router({}, store, 2).atlas.decide(prompt);
    const again = router({}, store, 2);
    await again.atlas.decide(prompt);
    await expect(again.atlas.decide(prompt)).rejects.toThrow(/budget exhausted/);
    expect(sent).toHaveLength(2);
    expect(again.calls.at(-1)).toMatchObject({ ok: false, notSent: true });
    expect(again.made.accounting().experiment.requestsUsed).toBe(2);
    expect(() => router({ model: "qwen3.5:4b" }, store)).toThrow(/refusing to continue/);
  });
});

describe("small mistakes in a reply", () => {
  const blank = "(the model gave no reason)";
  it.each<[string, object, object, string[]]>([
    ["a priority of 8", { priority: 8 }, { priority: 1 }, ["priority"]],
    ["a priority of -2", { priority: -2 }, { priority: 0 }, ["priority"]],
    ["an empty reason", { reason: "" }, { reason: blank }, ["reason"]],
    ["both", { priority: 8, reason: "  " }, { priority: 1, reason: blank }, ["priority", "reason"]],
  ])("keeps the choice despite %s, and records it", async (_name, wrong, repaired, repairs) => {
    answer = () => chat({ ...good, targetResource: "oak_log", ...wrong });
    const { calls, atlas: session } = router();
    const expected = { goal: "gather_wood", targetResource: "oak_log", ...repaired };
    expect(await session.decide(prompt)).toMatchObject(expected);
    expect(calls).toMatchObject([{ ok: true, repairs }]);
  });

  it("records no repair for a correct reply", async () => {
    const { calls, atlas: session } = router();
    await session.decide(prompt);
    expect(calls[0]!.repairs).toBeUndefined();
  });

  it.each<[string, object]>([
    ["an unknown goal", { goal: "fly" }],
    ["no goal", { goal: null }],
    ["a priority in words", { priority: "very high" }],
    ["no reason field", { reason: null }],
  ])("still refuses %s", async (_name, wrong) => {
    answer = () => chat({ ...good, priority: 8, ...wrong });
    const { calls, atlas: session } = router();
    await expect(session.decide(prompt)).rejects.toThrow();
    expect(calls[0]).toMatchObject({ ok: false });
    expect(calls[0]!.repairs).toBeUndefined();
  });
});

describe("the size of the prompt", () => {
  const seen = (prefix: string) =>
    Array.from({ length: 50 }, (_, i) => ({
      name: `${prefix}${i}_${"x".repeat(32)}`,
      distance: 20,
      direction: "north-east, higher up",
    }));
  // The same largest prompt as the paid solo test in demo.test.ts.
  const largest: CognitionPrompt = {
    ...prompt,
    health: 20,
    hunger: 20,
    inventory: Array.from({ length: 40 }, (_, i) => `waxed_weathered_cut_copper_stairs${i} x64`),
    memories: Array.from({ length: 16 }, () => "m".repeat(350)),
    surroundings: {
      range: 32,
      timeOfDay: 1_000,
      weather: "clear",
      unlit: "unknown",
      incomplete: [...VIEW_PARTS],
      hostiles: seen("h"),
      animals: seen("a"),
      otherCreatures: seen("o"),
      citizens: seen("c"),
      blocks: BLOCK_GROUPS.flatMap((group) => seen("b").map((s) => ({ ...s, group }))),
    },
    lastChosenActionOutcome: { task: "build_shelter", action: "buildShelter", success: true },
    bulletin: Array.from({ length: 12 }, () => `- ${"b".repeat(140)}`).join("\n"),
  };

  it("fits the context asked for even at a token per byte, with room for the reply", async () => {
    await router().atlas.decide(largest);
    const { messages, options } = sent[0]!.body as {
      messages: Array<{ content: string }>;
      options: { num_ctx: number; num_predict: number };
    };
    const bytes = messages.reduce((sum, m) => sum + Buffer.byteLength(m.content), 0);
    expect(bytes).toBeGreaterThan(8_192);
    expect(bytes + options.num_predict).toBeLessThan(options.num_ctx);
  });

  it("refuses a longer prompt instead of sending it", async () => {
    const { atlas: session, made } = router();
    await expect(session.decide({ ...largest, bulletin: "b".repeat(16_000) })).rejects.toThrow(
      /exceeds the input limit 16000/,
    );
    expect(sent).toHaveLength(0);
    expect(made.accounting().experiment.requestsUsed).toBe(0);
  });
});
