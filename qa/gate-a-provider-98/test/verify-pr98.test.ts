import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { CitizenProviderRegistry, createJsonFileCitizenSessionStore, PaidRequestGate, PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, expect, install, openaiWire, ready, until, withTimeout } from "../../gate-a-provider/test/support.js";

/**
 * Independent verification of Gemini's repair, PR #98 (source 2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99). OFFLINE: simulated transports only,
 * repo network guard on, synthetic keys. Ordinary assertions only: no it.fails, no skip. A test marked [RED] fails against #98 on purpose.
 */
install();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-98-")); dirs.push(d); return d; };
const prompt = (citizenName: string) => ({ citizenName, health: 20, hunger: 18, occupation: "settler", inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [], gameFacts: [] }) as never;
const validGate = (runId = "r-verify", maxRequests = 50) =>
  PaidRequestGate.fromApproval({ ownerApprovalReference: "qa", runId, maxRequests, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: runId } });

function gptRegistry(opts: { secret: string; model?: string; fetchImpl: (u: unknown, i?: RequestInit) => Promise<Response>; runId?: string }) {
  return new CitizenProviderRegistry({
    runId: opts.runId ?? "r-verify",
    assignments: [{ ...DEFAULT_1V1_ASSIGNMENTS[0]!, model: opts.model ?? "gpt-4o-mini" }],
    experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 },
    resolveSecret: () => opts.secret,
    allowPaidRequests: true,
    gate: validGate(opts.runId ?? "r-verify"),
    fetchImpl: opts.fetchImpl as never,
  });
}
const ok200 = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });

describe("credentials (PR claims: rejects ChatGPT JWTs, session ids, Claude OAuth/admin keys)", () => {
  it("control: a Platform-shaped key is sent under a valid approval", async () => {
    const auth: string[] = [];
    const r = gptRegistry({ secret: "sk-proj-offline-openai-synthetic-key", fetchImpl: async (_u, i) => { auth.push(new Headers(i?.headers).get("authorization") ?? ""); return ok200(openaiWire()); } });
    await r.providerFor("gpt-a").decide(prompt("GPT_A"));
    expect(auth).toEqual(["Bearer sk-proj-offline-openai-synthetic-key"]);
  });

  for (const [label, secret] of [
    ["ChatGPT-style JWT", "eyJhbGciOiJSUzI1NiJ9.chatgpt-subscription-session.sig"],
    ["browser session id", "sess-abcdefghijklmnop"],
    ["Claude key given to the GPT citizen", "sk-ant-api03-abcdefghijkl"],
  ] as const) {
    it(`[RED] ${label} used as the GPT credential, under a VALID approval: refused before any network use`, async () => {
      let sent = 0;
      let refused = false;
      try {
        const r = gptRegistry({ secret, fetchImpl: async () => { sent += 1; return ok200(openaiWire()); } });
        await r.providerFor("gpt-a").decide(prompt("GPT_A")).catch(() => undefined);
      } catch { refused = true; }
      expect({ refused: refused || sent === 0, sent }).toEqual({ refused: true, sent: 0 });
    });
  }
});

describe("model-response identity (PR claims: dated snapshots of the assigned model accepted, any other model fails closed with a hold)", () => {
  it("control: a dated snapshot of the SAME model is accepted (gpt-4o -> gpt-4o-2024-08-06)", async () => {
    const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.family === "gpt" ? { ...a, model: "gpt-4o" } : a)) });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: "gpt-4o-2024-08-06" }) }));
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(false);
    expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeDefined();
  });

  for (const [assigned, served] of [
    ["gpt-4o", "gpt-4o-mini-2024-07-18"],
    ["gpt-4.1", "gpt-4.1-mini-2025-04-14"],
    ["gpt-4o", "gpt-4o-audio-preview"],
  ] as const) {
    it(`[RED] assigned '${assigned}' but the reply says '${served}' served it: that is a different model, fail closed with a hold`, async () => {
      const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.family === "gpt" ? { ...a, model: assigned } : a)) });
      h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ model: served }) }));
      await h.tickCitizen("gpt-a");
      expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined();
      expect(h.registry.accounting().experiment.closed).toBe(true);
      expect(h.registry.accounting().citizens["gpt-a"]!.unverifiedHoldUsd).toBeGreaterThan(0);
    });
  }
});

describe("approval gating and emergency revoke, both families (independent of the 36)", () => {
  it("an expired approval blocks BOTH families before any call", async () => {
    const h = await ready();
    (h.gate as unknown as { now: () => Date }).now = () => new Date(Date.now() + 2 * 86_400_000);
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(h.openaiTransport.calls.length + h.claudeTransport.calls.length).toBe(0);
    expect(h.gate.snapshot.denied).toBeGreaterThanOrEqual(2);
  });

  it("one approval ceiling is shared: maxRequests=1 lets exactly one paid request leave across GPT + Claude", async () => {
    const h = await ready({ maxRequestsPerRun: 1 });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    await h.tickBoth();
    expect(h.openaiTransport.calls.length + h.claudeTransport.calls.length).toBe(1);
  });

  for (const family of ["gpt", "claude"] as const) {
    it(`${family}: gate.revoke() aborts a request that is already in flight (not only the next one)`, async () => {
      const h = await ready({ assignments: withTimeout(30_000) });
      const t = family === "gpt" ? h.openaiTransport : h.claudeTransport;
      const id = family === "gpt" ? "gpt-a" : "claude-a";
      t.setResponder(() => ({ hang: true }));
      await h.tickCitizenOnly(id);
      await until(() => t.calls.length === 1);
      const t0 = Date.now();
      h.gate.revoke("operator emergency stop");
      await until(() => !h.getCitizenRuntime(id)?.llmBusy, 3000, "in-flight request to stop");
      expect(Date.now() - t0).toBeLessThan(2500); // it did not wait out the 30 s timeout
      expect(t.calls).toHaveLength(1);
      expect(h.getCitizenRuntime(id)!.pendingLlm).toBeUndefined();
    });
  }
});

describe("cumulative accounting across three run ids with a real JSON session store", () => {
  it("run A -> B -> C: requests and spend never decrease, and the shared request ceiling binds across all three", async () => {
    const sessions = join(tmp(), "sessions.json");
    const answer = () => ({ rawBody: openaiWire({ usage: { input_tokens: 1000, output_tokens: 100 } }) });
    const claude = () => ({ rawBody: claudeWire({ usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) });
    let totalSent = 0;
    let lastSpend = 0;
    let lastRequests = 0;
    for (const runId of ["run-A", "run-B", "run-C"]) {
      const h = await ready({ runId, maxRequestsPerRun: 3, sessionStore: createJsonFileCitizenSessionStore(sessions) });
      h.openaiTransport.setResponder(answer);
      h.claudeTransport.setResponder(claude);
      const start = h.registry.accounting().experiment;
      expect(start.requestsUsed).toBeGreaterThanOrEqual(lastRequests);
      expect(start.spendUsd).toBeGreaterThanOrEqual(lastSpend - 1e-12);
      await h.tickBoth();
      totalSent += h.openaiTransport.calls.length + h.claudeTransport.calls.length;
      const end = h.registry.accounting().experiment;
      lastSpend = end.spendUsd;
      lastRequests = end.requestsUsed;
      await h.stop();
    }
    expect(totalSent).toBeLessThanOrEqual(3);
  });
});
