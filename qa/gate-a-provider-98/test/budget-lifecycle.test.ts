import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createInMemoryCitizenSessionStore, createJsonFileCitizenSessionStore, type CitizenSessionStore } from "@civ/cognition/routing";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, cost, emit, expect, GPT4O_MINI, install, openaiWire, ready, sleep, until, withTimeout } from "../../gate-a-provider/test/support.js";

/**
 * Mission 2: budget and lifecycle adversarial QA against PR #98 (2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99). OFFLINE (simulated transports,
 * synthetic keys). Does not repeat the 36 regressions or the #87 lifecycle tests. [RED] = fails on #98 on purpose (ordinary assertion).
 */
install();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-m2-")); dirs.push(d); return d; };
type H = Awaited<ReturnType<typeof ready>>;
const sent = (h: H) => h.openaiTransport.calls.length + h.claudeTransport.calls.length;
const answers = (h: H, usage = { input_tokens: 1000, output_tokens: 100 }) => {
  h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage }) }));
  h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { ...usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) }));
};
/** What ONE in-flight request reserves (per family), measured with a throwaway harness. */
async function reserveOf(family: "gpt" | "claude"): Promise<number> {
  const h = await ready({ assignments: withTimeout(30_000).map((a) => ({ ...a, maxRetries: 0 })) });
  const id = family === "gpt" ? "gpt-a" : "claude-a";
  const t = family === "gpt" ? h.openaiTransport : h.claudeTransport;
  t.setResponder(() => ({ hang: true }));
  await h.tickCitizenOnly(id);
  await until(() => t.calls.length === 1);
  const r = h.registry.accounting().experiment.reservedUsd;
  h.registry.providerFor(id).cancel();
  await h.stop();
  return r;
}

describe("1. concurrent GPT + Claude under one ceiling", () => {
  it("[control] request ceiling: two citizens ticking at the same instant never exceed maxRequestsPerRun", async () => {
    const h = await ready({ maxRequestsPerRun: 1 });
    answers(h);
    await Promise.all([h.tickCitizenOnly("gpt-a"), h.tickCitizenOnly("claude-a")]);
    await h.waitForPendingOps();
    expect(sent(h)).toBe(1);
  });

  it("one spend allowance that fits ONE in-flight reservation: two simultaneous requests cannot both leave", async () => {
    const rg = await reserveOf("gpt");
    const rc = await reserveOf("claude");
    const allowance = Math.max(rg, rc) + 1e-9;
    const assignments = withTimeout(30_000).map((a) => ({ ...a, maxRetries: 0 }));
    const h = await ready({ assignments, spendAllowanceUsd: allowance });
    h.openaiTransport.setResponder(() => ({ hang: true }));
    h.claudeTransport.setResponder(() => ({ hang: true }));
    await Promise.all([h.tickCitizenOnly("gpt-a"), h.tickCitizenOnly("claude-a")]);
    await sleep(150);
    expect(sent(h)).toBe(1);
    expect(h.registry.accounting().experiment.reservedUsd).toBeLessThanOrEqual(allowance + 1e-12);
    for (const id of ["gpt-a", "claude-a"]) h.registry.providerFor(id).cancel();
  });
});

describe("2. crash during a request, restart under a different run id", () => {
  for (const family of ["gpt", "claude"] as const) {
    it(`[control] ${family}: a request that left the process before the crash is still held after restart (the provider may have billed it)`, async () => {
      const id = family === "gpt" ? "gpt-a" : "claude-a";
      const R = await reserveOf(family);
      const assignments = withTimeout(30_000).map((a) => ({ ...a, maxRetries: 0 }));
      const sessions = join(tmp(), "sessions.json");
      const allowance = R * 1.5; // one reservation fits; a second only if the first request's hold vanished
      const a = await ready({ runId: "crash-A", assignments, spendAllowanceUsd: allowance, sessionStore: createJsonFileCitizenSessionStore(sessions) });
      const ta = family === "gpt" ? a.openaiTransport : a.claudeTransport;
      ta.setResponder(() => ({ hang: true }));
      await a.tickCitizenOnly(id);
      await until(() => ta.calls.length === 1); // the request is on the wire. We now "crash": no cancel, no stop, nothing else runs.

      let b: H | undefined;
      let refused = false;
      try { b = await ready({ runId: "crash-B", assignments, spendAllowanceUsd: allowance, sessionStore: createJsonFileCitizenSessionStore(sessions) }); } catch { refused = true; }
      let sentAfter = 0;
      if (b) {
        answers(b);
        for (let i = 0; i < 4; i += 1) await b.tickCitizen(id);
        sentAfter = family === "gpt" ? b.openaiTransport.calls.length : b.claudeTransport.calls.length;
        expect(b.registry.accounting().citizens[id]!.unverifiedHoldUsd).toBeGreaterThan(0);
      }
      a.registry.providerFor(id).cancel();
      expect({ refusedOrNoSecondRequest: refused || sentAfter === 0 }).toEqual({ refusedOrNoSecondRequest: true });
    });
  }
});

describe("3. revocation during backoff", () => {
  for (const family of ["gpt", "claude"] as const) {
    it(`${family}: revoked while the retry timer is waiting -> the retry is never sent`, async () => {
      const id = family === "gpt" ? "gpt-a" : "claude-a";
      const assignments = withTimeout(30_000).map((a) => ({ ...a, maxRetries: 3 }));
      const h = await ready({ assignments, retryBaseDelayMs: 600 });
      const t = family === "gpt" ? h.openaiTransport : h.claudeTransport;
      t.setResponder(() => ({ status: 503, rawBody: JSON.stringify({ error: { type: "server_error", message: "x" } }) }));
      await h.tickCitizenOnly(id);
      await until(() => t.calls.length === 1);
      await sleep(80); // inside the 600 ms backoff
      h.gate.revoke("operator emergency stop during backoff");
      await h.waitForPendingOps(5000);
      await sleep(900);
      expect(t.calls).toHaveLength(1);
      expect(h.getCitizenRuntime(id)!.pendingLlm).toBeUndefined();
    });
  }
});

describe("4. unknown usage and incomplete billing information", () => {
  const closedWithHold = (h: H, id: string) => {
    const a = h.registry.accounting();
    return { closed: a.experiment.closed, hold: a.citizens[id]!.unverifiedHoldUsd > 0, decided: h.getCitizenRuntime(id)!.pendingLlm !== undefined };
  };
  it("[control] missing usage block: fail closed with a hold, no decision", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: null }) }));
    await h.tickCitizen("gpt-a");
    expect(closedWithHold(h, "gpt-a")).toEqual({ closed: true, hold: true, decided: false });
  });
  it("[RED] gpt: reasoning_tokens larger than output_tokens contradicts 'subset of output' (billing information is inconsistent): fail closed", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 5000 }, total_tokens: 550 } }) }));
    await h.tickCitizen("gpt-a");
    expect(closedWithHold(h, "gpt-a")).toEqual({ closed: true, hold: true, decided: false });
  });
  it("[RED] gpt: cached_tokens larger than input_tokens is impossible: fail closed", async () => {
    const h = await ready();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 9000 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 120 } }) }));
    await h.tickCitizen("gpt-a");
    expect(closedWithHold(h, "gpt-a")).toEqual({ closed: true, hold: true, decided: false });
  });
  it("[control] claude: missing output_tokens fails closed with a hold", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: 100 } }) }));
    await h.tickCitizen("claude-a");
    expect(closedWithHold(h, "claude-a")).toEqual({ closed: true, hold: true, decided: false });
  });
  it("[control] claude: string token counts fail closed", async () => {
    const h = await ready();
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ usage: { input_tokens: "100", output_tokens: "20" } }) }));
    await h.tickCitizen("claude-a");
    expect(closedWithHold(h, "claude-a").closed).toBe(true);
  });
});

describe("5. stale model responses after death / disconnect", () => {
  for (const [label, type] of [["death", "CitizenBodyDied"], ["disconnect", "CitizenDisconnected"]] as const) {
    it(`a reply that arrives after ${label} makes no decision and is STILL charged (the provider billed it)`, async () => {
      const h = await ready({ assignments: withTimeout(30_000) });
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      h.openaiTransport.setResponder(async () => { await wait; return { rawBody: openaiWire({ usage: { input_tokens: 1000, output_tokens: 100 } }) }; });
      await h.tickCitizenOnly("gpt-a");
      await until(() => h.openaiTransport.calls.length === 1);
      emit(h, type, "gpt-a", { reason: label });
      release();
      await sleep(200);
      expect(h.getCitizenRuntime("gpt-a")!.pendingLlm).toBeUndefined();
      const a = h.registry.accounting().citizens["gpt-a"]!;
      expect(a.estimatedSpendUsd + a.unverifiedHoldUsd).toBeGreaterThanOrEqual(cost(GPT4O_MINI, 1000, 100) - 1e-12);
      expect(h.decisions()).toEqual([]);
    });
  }
});

describe("6. failed persistence, corrupted budget state, partial writes", () => {
  const spendOnce = async (store: CitizenSessionStore, runId = "p-A") => {
    const h = await ready({ runId, sessionStore: store });
    answers(h);
    await h.tickBoth();
    const acc = h.registry.accounting();
    await h.stop();
    return acc;
  };

  it("[control] a truncated session file stops startup instead of starting with zero spend", async () => {
    const file = join(tmp(), "sessions.json");
    await spendOnce(createJsonFileCitizenSessionStore(file));
    const raw = readFileSync(file, "utf8");
    writeFileSync(file, raw.slice(0, Math.floor(raw.length / 2)));
    await expect(ready({ runId: "p-B", sessionStore: createJsonFileCitizenSessionStore(file) })).rejects.toBeDefined();
  });

  it("[RED] one citizen's record lost from the file (partial write / manual edit) while the budget envelope still shows spend: startup must refuse, not silently restart that citizen at zero", async () => {
    const file = join(tmp(), "sessions.json");
    const before = await spendOnce(createJsonFileCitizenSessionStore(file));
    expect(before.experiment.requestsUsed).toBe(2);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(parsed.__envelope__).toBeDefined(); // precondition: the envelope persisted the totals
    delete parsed["gpt-a"];
    writeFileSync(file, JSON.stringify(parsed));
    let refused = false;
    let after: H | undefined;
    try { after = await ready({ runId: "p-B", sessionStore: createJsonFileCitizenSessionStore(file) }); } catch { refused = true; }
    const carried = after ? after.registry.accounting().experiment.requestsUsed >= before.experiment.requestsUsed : false;
    expect({ refusedOrCarried: refused || carried }).toEqual({ refusedOrCarried: true });
  });

  it("[control] the budget envelope is deleted but citizen records remain: a closure still survives (it is written to every citizen)", async () => {
    const file = join(tmp(), "sessions.json");
    const store = createJsonFileCitizenSessionStore(file);
    const h = await ready({ runId: "p-A", sessionStore: store });
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ usage: null }) })); // unknown usage => experiment closed
    await h.tickCitizen("gpt-a");
    expect(h.registry.accounting().experiment.closed).toBe(true);
    await h.stop();
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete parsed.__envelope__;
    writeFileSync(file, JSON.stringify(parsed));
    const h2 = await ready({ runId: "p-B", sessionStore: createJsonFileCitizenSessionStore(file) });
    expect(h2.registry.accounting().experiment.closed).toBe(true);
  });

  it("[control] a store whose save() starts failing: paid requests stop (the spend can no longer be recorded)", async () => {
    const real = createInMemoryCitizenSessionStore();
    let failing = false;
    const store: CitizenSessionStore = { ...real, save: (r) => { if (failing) throw new Error("disk full"); real.save(r); }, saveEnvelope: (e) => { if (failing) throw new Error("disk full"); real.saveEnvelope?.(e); } };
    const h = await ready({ sessionStore: store });
    answers(h);
    await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls).toHaveLength(1);
    failing = true;
    for (let i = 0; i < 4; i += 1) await h.tickCitizen("gpt-a");
    expect(h.openaiTransport.calls.length).toBeLessThanOrEqual(2); // at most the request that was already in progress when persistence broke
  });

  it("[control] a leftover .tmp file from an interrupted atomic write is ignored and never read as state", async () => {
    const file = join(tmp(), "sessions.json");
    await spendOnce(createJsonFileCitizenSessionStore(file));
    writeFileSync(`${file}.tmp`, "{ not json");
    const h = await ready({ runId: "p-A", sessionStore: createJsonFileCitizenSessionStore(file) });
    expect(h.registry.accounting().experiment.requestsUsed).toBe(2);
  });

  it("[control] a hand-edited negative spend in the stored account is rejected, not used to LOWER the carried spend", async () => {
    const file = join(tmp(), "sessions.json");
    await spendOnce(createJsonFileCitizenSessionStore(file));
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, { account: { estimatedSpendUsd: number } }>;
    parsed["gpt-a"]!.account.estimatedSpendUsd = -5;
    writeFileSync(file, JSON.stringify(parsed));
    let refused = false;
    let spend = 0;
    try { spend = (await ready({ runId: "p-B", sessionStore: createJsonFileCitizenSessionStore(file) })).registry.accounting().citizens["gpt-a"]!.estimatedSpendUsd; } catch { refused = true; }
    expect({ refusedOrNonNegative: refused || spend >= 0 }).toEqual({ refusedOrNonNegative: true });
  });
});

void DEFAULT_1V1_ASSIGNMENTS;
