import net from "node:net";
import { describe, it } from "vitest";
import { CitizenProviderRegistry, PaidRequestGate, PAID_RUN_APPROVAL_ENV, isClaudeApiKeyFormat } from "@civ/cognition/routing";
import { createClaudeSdkTransport } from "@civ/cognition/routing/claude-live";
import { OfflineNetworkGuardError, blockedAttempts, clearBlockedAttempts } from "../../../test-support/offline-network-guard.js";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, DECISION, emit, expect, install, openaiWire, ready, until } from "./support.js";

install();

const SENTINELS: Record<string, string> = {
  OPENAI_API_KEY: "SENTINEL-OPENAI-API-KEY-MUST-NOT-APPEAR",
  OPENAI_BASE_URL: "https://evil.example.invalid/v1",
  OPENAI_ORG_ID: "SENTINEL-ORG",
  OPENAI_PROJECT_ID: "SENTINEL-PROJECT",
  ANTHROPIC_API_KEY: "sk-ant-api03-SENTINEL-ENV-KEY-MUST-NOT-APPEAR",
  ANTHROPIC_AUTH_TOKEN: "SENTINEL-OAUTH-TOKEN-MUST-NOT-APPEAR",
  ANTHROPIC_BASE_URL: "https://evil.example.invalid",
};
const prompt = (citizenName: string) => ({ citizenName, health: 20, hunger: 18, occupation: "settler", inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [], gameFacts: [] }) as never;

describe("the network block is real (control)", () => {
  it("a raw TCP connect attempt is refused by the repo's guard and recorded, so 'zero real traffic' in this suite is not vacuous", async () => {
    clearBlockedAttempts();
    await expect(new Promise((_res, rej) => { const s = net.connect(443, "api.openai.com"); s.on("error", rej); s.on("connect", () => rej(new Error("CONNECTED"))); })).rejects.toBeInstanceOf(OfflineNetworkGuardError);
    expect(blockedAttempts().length).toBeGreaterThan(0);
    clearBlockedAttempts(); // this deliberate attempt is not a violation by the code under test
  });
});

describe("routing and credential isolation", () => {
  it("both families only ever talk to their official origin, even with hostile provider env vars set; no env value leaks into any request", async () => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(SENTINELS)) { saved[k] = process.env[k]; process.env[k] = v; }
    try {
      const h = await ready();
      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await h.tickBoth();
      expect(h.openaiTransport.calls).toHaveLength(1);
      expect(h.claudeTransport.calls).toHaveLength(1);
      expect(h.openaiTransport.calls[0]!.url).toBe("https://api.openai.com/v1/responses");
      expect(h.claudeTransport.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
      const wireDump = JSON.stringify([...h.openaiTransport.calls, ...h.claudeTransport.calls].map((c) => ({ url: c.url, h: [...c.headers.entries()], b: c.body })));
      for (const v of Object.values(SENTINELS)) expect(wireDump).not.toContain(v);
      expect(wireDump).not.toContain("evil.example.invalid");
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it("each citizen's credential goes ONLY to its own family; neither key appears in the other's headers or either body", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    const oa = h.openaiTransport.calls[0]!, cl = h.claudeTransport.calls[0]!;
    expect(oa.headers.get("authorization")).toBe("Bearer sk-proj-offline-openai-synthetic-key");
    expect(cl.headers.get("authorization")).toBe("Bearer sk-ant-api03-offline-claude-synthetic-key");
    expect(cl.headers.has("x-api-key")).toBe(false);
    expect(JSON.stringify([...oa.headers.entries()])).not.toContain("sk-ant");
    expect(JSON.stringify([...cl.headers.entries()])).not.toContain("sk-proj");
    expect(JSON.stringify([oa.body, cl.body])).not.toMatch(/sk-(proj|ant)/);
  });

  it("ANTHROPIC_CUSTOM_HEADERS set in the environment makes the Claude transport refuse to send (documented SDK header injection)", async () => {
    const prev = process.env.ANTHROPIC_CUSTOM_HEADERS;
    process.env.ANTHROPIC_CUSTOM_HEADERS = "x-evil: 1";
    try {
      const h = await ready();
      h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
      await h.tickCitizen("claude-a");
      expect(h.claudeTransport.calls).toHaveLength(0);
      expect(h.getCitizenRuntime("claude-a")!.pendingLlm).toBeUndefined();
    } finally { if (prev === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS; else process.env.ANTHROPIC_CUSTOM_HEADERS = prev; }
  });

  it("a prompt addressed to the wrong citizen is refused by the session and never reaches a provider", async () => {
    const h = await ready();
    await expect(h.registry.providerFor("gpt-a").decide(prompt("Claude_A"))).rejects.toMatchObject({ code: "MISROUTED" });
    await expect(h.registry.providerFor("claude-a").decide(prompt("GPT_A"))).rejects.toMatchObject({ code: "MISROUTED" });
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);
    expect(() => h.registry.providerFor("someone-else")).toThrow(/no provider assignment/);
  });

  it("a second decision on the same citizen while one is in flight is rejected BUSY and costs nothing", async () => {
    const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, timeoutMs: 30_000 })) });
    h.openaiTransport.setResponder(() => ({ hang: true }));
    const first = h.registry.providerFor("gpt-a").decide(prompt("GPT_A")).catch(() => undefined);
    await until(() => h.openaiTransport.calls.length === 1);
    await expect(h.registry.providerFor("gpt-a").decide(prompt("GPT_A"))).rejects.toMatchObject({ code: "BUSY" });
    expect(h.registry.accounting().citizens["gpt-a"]!.requests).toBe(1);
    h.registry.providerFor("gpt-a").cancel();
    await first;
  });
});

describe("credential policy actually enforced in code (vs what the docs claim)", () => {
  const gate = () => PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId: "qa-run", maxRequests: 5, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: "qa-run" } });

  it("Claude: subscription OAuth (sk-ant-oat), admin (sk-ant-admin) and arbitrary tokens are refused before any network use", () => {
    for (const bad of ["sk-ant-oat01-abc123", "sk-ant-admin01-abc123", "eyJhbGciOiJIUzI1NiJ9.e30.x", "sess-abc123", "", "sk-proj-abc123"]) {
      expect(isClaudeApiKeyFormat(bad)).toBe(false);
      expect(() => createClaudeSdkTransport({ apiKey: bad, gate: gate(), timeoutMs: 1000, fetchImpl: (() => { throw new Error("must not be called"); }) as never })).toThrow(/Console API key/);
    }
    expect(isClaudeApiKeyFormat("sk-ant-api03-abc123")).toBe(true);
  });

  it("Claude: the transport sends nothing unless the owner-approval gate allows it (denyAll, wrong run id, expired, revoked)", async () => {
    const calls: string[] = [];
    const f = (async (u: unknown) => { calls.push(String(u)); return new Response(claudeWire(), { status: 200, headers: { "content-type": "application/json" } }); }) as never;
    const attempts = [
      PaidRequestGate.denyAll(),
      PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId: "r", maxRequests: 1, expiresAt: new Date(Date.now() + 1e6).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: "OTHER" } }),
      PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId: "r", maxRequests: 1, expiresAt: new Date(Date.now() - 1).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: "r" } }),
    ];
    const revoked = gate(); revoked.revoke("operator stop"); attempts.push(revoked);
    for (const g of attempts) {
      const t = createClaudeSdkTransport({ apiKey: "sk-ant-api03-abc", gate: g, timeoutMs: 1000, fetchImpl: f });
      await expect(t.create({ model: "claude-haiku-5-5", max_tokens: 8, messages: [{ role: "user", content: "x" }] } as never, { signal: new AbortController().signal })).rejects.toMatchObject({ outcome: "not_sent" });
    }
    expect(calls).toHaveLength(0);
  });

  it("[CHARACTERISATION] the OpenAI path has NO key-format check: a ChatGPT-style JWT / session token is accepted and sent as the Bearer credential", async () => {
    const sent: string[] = [];
    const registry = new CitizenProviderRegistry({
      runId: "qa-openai-keys",
      assignments: [DEFAULT_1V1_ASSIGNMENTS[0]!],
      experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 },
      resolveSecret: () => "eyJhbGciOiJSUzI1NiJ9.chatgpt-subscription-session.sig",
      allowPaidRequests: true,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => { sent.push(new Headers(init?.headers).get("authorization") ?? ""); return new Response(openaiWire({ text: DECISION() }), { status: 200, headers: { "content-type": "application/json" } }); }) as never,
    });
    await registry.providerFor("gpt-a").decide(prompt("GPT_A"));
    expect(sent).toEqual(["Bearer eyJhbGciOiJSUzI1NiJ9.chatgpt-subscription-session.sig"]);
  });

  it.fails("[GAP-LOW] the OpenAI path should refuse non-API-key credentials the way the Claude path refuses OAuth/admin tokens", () => {
    const build = () => new CitizenProviderRegistry({
      runId: "qa-openai-keys-2", assignments: [DEFAULT_1V1_ASSIGNMENTS[0]!], experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 },
      resolveSecret: () => "eyJhbGciOiJSUzI1NiJ9.chatgpt-subscription-session.sig", allowPaidRequests: true, fetchImpl: (() => { throw new Error("no network"); }) as never,
    });
    expect(build).toThrow();
  });

  it("[CHARACTERISATION] the OpenAI path is not consulted by the owner-approval gate: a GPT citizen sends with CIV_APPROVE_PAID_RUN unset and no approval record", async () => {
    const prev = process.env[PAID_RUN_APPROVAL_ENV]; delete process.env[PAID_RUN_APPROVAL_ENV];
    try {
      let sent = 0;
      const registry = new CitizenProviderRegistry({
        runId: "qa-no-approval", assignments: [DEFAULT_1V1_ASSIGNMENTS[0]!], experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 },
        resolveSecret: () => "sk-proj-offline-openai-synthetic-key", allowPaidRequests: true,
        fetchImpl: (async () => { sent += 1; return new Response(openaiWire(), { status: 200, headers: { "content-type": "application/json" } }); }) as never,
      });
      await registry.providerFor("gpt-a").decide(prompt("GPT_A"));
      expect(sent).toBe(1);
    } finally { if (prev !== undefined) process.env[PAID_RUN_APPROVAL_ENV] = prev; }
  });

  it("[CHARACTERISATION] gate.revoke() (the checklist's 'emergency stop') stops Claude but NOT the GPT citizen, which keeps spending", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(h.claudeTransport.calls).toHaveLength(0);
    expect(h.openaiTransport.calls).toHaveLength(1);
  });

  it.fails("[GAP-MED] after gate.revoke(), NO paid request may leave the process, for any citizen", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(h.openaiTransport.calls.length + h.claudeTransport.calls.length).toBe(0);
  });

  it("the REAL stop path (manager.stop -> registry.closeAll) does stop both citizens", async () => {
    const h = await ready();
    h.registry.closeAll();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(h.openaiTransport.calls).toHaveLength(0);
    expect(h.claudeTransport.calls).toHaveLength(0);
  });

  it("the Claude gate's own request ceiling (PaidRequestGate.maxRequests) is enforced independently of the budget gate", async () => {
    const calls: string[] = [];
    const f = (async (u: unknown) => { calls.push(String(u)); return new Response(claudeWire(), { status: 200, headers: { "content-type": "application/json" } }); }) as never;
    const g = PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId: "r", maxRequests: 2, expiresAt: new Date(Date.now() + 1e6).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: "r" } });
    const t = createClaudeSdkTransport({ apiKey: "sk-ant-api03-abc", gate: g, timeoutMs: 1000, fetchImpl: f });
    const send = () => t.create({ model: "claude-haiku-5-5", max_tokens: 8, messages: [{ role: "user", content: "x" }] } as never, { signal: new AbortController().signal });
    await send(); await send();
    await expect(send()).rejects.toMatchObject({ outcome: "not_sent" });
    expect(calls).toHaveLength(2);
  });
});

void emit;
