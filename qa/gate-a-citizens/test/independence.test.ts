import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createJsonFileCitizenSessionStore } from "@civ/cognition/routing";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, expect, install, openaiWire, ready, DECISION } from "../../gate-a-provider/test/support.js";

/**
 * Mission 4: distinct GPT and Claude citizens through the INTEGRATED path (AgentManager -> SQLite store -> context pack -> registry ->
 * wire request), against PR #98 (2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99). OFFLINE: simulated transports, synthetic keys. The registry-level
 * identity/statelessness/limits are already covered in packages/cognition/src/routing/citizen-routing.test.ts and #87; not repeated here.
 * Ordinary assertions only. Anything marked [GAP] fails on purpose; [LIMIT] is a green characterization of what only a real trial can settle.
 */
install();
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "gate-a-cit-")); dirs.push(d); return d; };
type H = Awaited<ReturnType<typeof ready>>;
const wire = (h: H) => ({
  gpt: h.openaiTransport.calls.map((c) => JSON.stringify(c.body)).join("\n"),
  claude: h.claudeTransport.calls.map((c) => JSON.stringify(c.body)).join("\n"),
});
/** Provenance rule (SEC-001): a memory/fact is usable only with a stored actor-private source event whose text it matches. */
function seedPrivate(h: H, id: string, tag: string, related?: string): void {
  const source = (eid: string, message: string) => {
    (h.store as unknown as { appendEvent: (e: unknown) => void }).appendEvent({ id: eid, citizenId: id, type: "TaskCompleted", timestamp: "2026-01-01T00:00:00.000Z", payload: { message, visibility: { class: "actor_private" } } });
    return eid;
  };
  const memoryText = `${tag}-PRIVATE-MEMORY`;
  h.store.addMemory({ id: `mem-${tag}`, citizenId: id, kind: "episodic", content: memoryText, importance: 0.99, createdAt: "2026-01-01T00:00:00.000Z", ...(related ? { relatedCitizenId: related } : {}) }, { sourceEventId: source(`ev-m-${tag}`, memoryText) });
  const factText = `${tag}-PRIVATE-FACT`;
  h.store.upsertPersistentFact({ id: `fact-${tag}`, citizenId: id, factKey: `private:${tag}`, content: factText, kind: "observed_fact", sourceEventId: source(`ev-f-${tag}`, factText) });
}
const replies = (h: H) => {
  h.openaiTransport.setResponder(() => ({ rawBody: openaiWire({ text: DECISION("gather_food", "GPT-REPLY-MARKER") }) }));
  h.claudeTransport.setResponder(() => ({ rawBody: claudeWire({ text: DECISION("mine_stone", "CLAUDE-REPLY-MARKER") }) }));
};

describe("distinct identity", () => {
  it("two citizens, two sessions, two providers, evidence rows carry the exact family/model/citizen", async () => {
    const h = await ready();
    replies(h);
    await h.tickBoth();
    expect(h.registry.providerFor("gpt-a")).not.toBe(h.registry.providerFor("claude-a"));
    expect(h.registry.providerFor("gpt-a").sessionId).not.toBe(h.registry.providerFor("claude-a").sessionId);
    const ev = h.registry.evidenceLog().filter((e) => e.outcome === "decided");
    expect(ev.map((e) => [e.citizenId, e.family, e.model, e.decidedBy]).sort()).toEqual([
      ["claude-a", "claude", "claude-haiku-5-5", "anthropic-messages"],
      ["gpt-a", "gpt", "gpt-4o-mini", "openai-responses"],
    ]);
    expect(new Set(ev.map((e) => e.sessionId)).size).toBe(2);
  });

  it("each citizen has its own personality record, distinct from the other's", async () => {
    const h = await ready();
    const a = h.store.getCitizen("gpt-a")!.personalityJson;
    await h.tickBoth();
    const personalities = ["gpt-a", "claude-a"].map((id) => h.store.getCitizen(id)!.personalityJson);
    expect(personalities.every((p) => typeof p === "string" && p.length > 2)).toBe(true);
    expect(personalities[0]).not.toBe(personalities[1]);
    expect(a === undefined || a === null || typeof a === "string").toBe(true);
  });

  it("each citizen's request carries its own key and only its own name", async () => {
    const h = await ready();
    replies(h);
    await h.tickBoth();
    const g = h.openaiTransport.calls[0]!, c = h.claudeTransport.calls[0]!;
    expect(g.apiKey).toBe("sk-proj-offline-openai-synthetic-key");
    expect(JSON.stringify(g.body)).toContain("GPT_A");
    expect(JSON.stringify(g.body)).not.toContain("Claude_A\"");
    expect(JSON.stringify(c.body)).toContain("Claude_A");
  });
});

describe("private memory through the real prompt builder", () => {
  it("a memory and a persistent fact owned by one citizen reach only that citizen's wire request", async () => {
    const h = await ready();
    replies(h);
    seedPrivate(h, "gpt-a", "GPTA");
    seedPrivate(h, "claude-a", "CLAUDEA");
    await h.tickBoth();
    const w = wire(h);
    expect(w.gpt).toContain("GPTA-PRIVATE-MEMORY");
    expect(w.gpt).toContain("GPTA-PRIVATE-FACT");
    expect(w.claude).toContain("CLAUDEA-PRIVATE-MEMORY");
    expect(w.claude).toContain("CLAUDEA-PRIVATE-FACT");
    expect(w.gpt).not.toContain("CLAUDEA-PRIVATE");
    expect(w.claude).not.toContain("GPTA-PRIVATE");
  });

  it("a memory that names the OTHER citizen as related is still owned by, and shown to, only its owner", async () => {
    const h = await ready();
    replies(h);
    seedPrivate(h, "gpt-a", "GPTA-SAW-CLAUDE", "claude-a");
    await h.tickBoth();
    expect(wire(h).gpt).toContain("GPTA-SAW-CLAUDE-PRIVATE-MEMORY");
    expect(wire(h).claude).not.toContain("GPTA-SAW-CLAUDE");
  });
});

describe("isolated conversation state", () => {
  it("a reply produced for one citizen never appears in the other's later requests, and is not replayed to its own author", async () => {
    const h = await ready();
    replies(h);
    await h.tickBoth();
    await h.tickBoth();
    await h.tickBoth();
    const w = wire(h);
    expect(h.openaiTransport.calls.length).toBeGreaterThanOrEqual(2);
    expect(w.claude).not.toContain("GPT-REPLY-MARKER");
    expect(w.gpt).not.toContain("CLAUDE-REPLY-MARKER");
    expect(w.gpt).not.toContain("GPT-REPLY-MARKER");
    expect(w.claude).not.toContain("CLAUDE-REPLY-MARKER");
  });

  it("no server-side conversation state: no previous_response_id / conversation / user key, store:false, one user message per Claude call", async () => {
    const h = await ready();
    replies(h);
    await h.tickBoth();
    await h.tickBoth();
    for (const c of h.openaiTransport.calls) {
      expect(Object.keys(c.body)).not.toEqual(expect.arrayContaining(["previous_response_id"]));
      expect(c.body).not.toHaveProperty("conversation");
      expect(c.body).not.toHaveProperty("user");
      expect(c.body.store).toBe(false);
    }
    for (const c of h.claudeTransport.calls) {
      const messages = (c.body as { messages?: unknown[] }).messages ?? [];
      expect(messages).toHaveLength(1);
    }
  });
});

describe("citizen-specific budgets, end to end", () => {
  it("a per-citizen request limit stops that citizen only, is recorded against it, and still binds after a restart under a new run id", async () => {
    const assignments = DEFAULT_1V1_ASSIGNMENTS.map((a) => (a.citizenId === "gpt-a" ? { ...a, limits: { maxRequests: 1 } } : a));
    const sessions = join(tmp(), "sessions.json");
    const a = await ready({ runId: "ind-A", assignments, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(a);
    for (let i = 0; i < 3; i += 1) await a.tickBoth();
    expect(a.openaiTransport.calls).toHaveLength(1);
    expect(a.claudeTransport.calls.length).toBeGreaterThanOrEqual(2);
    const acc = a.registry.accounting().citizens;
    expect(acc["gpt-a"]!.requests).toBe(1);
    expect(acc["claude-a"]!.requests).toBe(a.claudeTransport.calls.length);
    await a.stop();
    const b = await ready({ runId: "ind-B", assignments, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(b);
    for (let i = 0; i < 2; i += 1) await b.tickBoth();
    expect(b.openaiTransport.calls).toHaveLength(0); // gpt-a's one request was used in run A; the limit is cumulative
    expect(b.claudeTransport.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("persistent restart state with a real database file", () => {
  it("memory, personality and session survive a same-run restart, stay private, and the new run keeps identity while renewing sessions", async () => {
    const db = join(tmp(), "civ.sqlite");
    const sessions = join(tmp(), "sessions.json");
    const a = await ready({ runId: "persist-1", databasePath: db, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(a);
    seedPrivate(a, "gpt-a", "GPTA");
    seedPrivate(a, "claude-a", "CLAUDEA");
    await a.tickBoth();
    const sess1 = { g: a.registry.providerFor("gpt-a").sessionId, c: a.registry.providerFor("claude-a").sessionId };
    const pers1 = ["gpt-a", "claude-a"].map((id) => a.store.getCitizen(id)!.personalityJson);
    await a.stop();

    const b = await ready({ runId: "persist-1", databasePath: db, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(b);
    await b.tickBoth();
    expect(b.registry.providerFor("gpt-a").sessionId).toBe(sess1.g);
    expect(b.registry.providerFor("claude-a").sessionId).toBe(sess1.c);
    expect(["gpt-a", "claude-a"].map((id) => b.store.getCitizen(id)!.personalityJson)).toEqual(pers1);
    expect(wire(b).gpt).toContain("GPTA-PRIVATE-MEMORY");
    expect(wire(b).claude).toContain("CLAUDEA-PRIVATE-MEMORY");
    expect(wire(b).gpt).not.toContain("CLAUDEA");
    expect(wire(b).claude).not.toContain("GPTA");
    await b.stop();

    const c = await ready({ runId: "persist-2", databasePath: db, sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(c);
    await c.tickBoth();
    expect(c.registry.providerFor("gpt-a").sessionId).not.toBe(sess1.g);
    expect(c.registry.providerFor("gpt-a").family).toBe("gpt");
    expect(c.registry.providerFor("claude-a").family).toBe("claude");
    expect(wire(c).gpt).toContain("GPTA-PRIVATE-MEMORY");
    expect(wire(c).gpt).not.toContain("CLAUDEA");
    expect(wire(c).claude).not.toContain("GPTA");
  });

  it("the persisted session file holds no memory, prompt, reply or key text", async () => {
    const sessions = join(tmp(), "sessions.json");
    const h = await ready({ runId: "persist-3", sessionStore: createJsonFileCitizenSessionStore(sessions) });
    replies(h);
    seedPrivate(h, "gpt-a", "GPTA");
    await h.tickBoth();
    const raw = readFileSync(sessions, "utf8");
    for (const needle of ["GPTA-PRIVATE", "GPT-REPLY-MARKER", "CLAUDE-REPLY-MARKER", "sk-proj-offline", "sk-ant-api03-offline"]) expect(raw).not.toContain(needle);
  });
});

describe("simulated or heuristic decisions versus real model decisions", () => {
  const withFallback = DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, fallback: { kind: "heuristic" as const } }));
  it("a heuristic decision is never stored, accounted or evidenced as a paid model decision", async () => {
    const h = await ready({ assignments: withFallback, spendAllowanceUsd: 0.00005 });
    await h.tickBoth();
    expect(h.openaiTransport.calls.length + h.claudeTransport.calls.length).toBe(0);
    expect(h.decisions().map((d) => d.provider)).toEqual(["heuristic", "heuristic"]);
    expect(h.registry.evidenceLog().filter((e) => e.outcome === "fallback").map((e) => e.decidedBy)).toEqual(["heuristic", "heuristic"]);
    for (const id of ["gpt-a", "claude-a"]) {
      const a = h.registry.accounting().citizens[id]!;
      expect([a.requests, a.inputTokens, a.outputTokens, a.estimatedSpendUsd]).toEqual([0, 0, 0, 0]);
    }
  });

  it("[GAP] a decision that came through an injected test transport is labelled exactly like a real provider decision: nothing in the stored event or evidence row records the transport as simulated", async () => {
    const h = await ready();
    replies(h);
    await h.tickBoth();
    const stored = h.store.listAllEventsForObserver().filter((e) => e.type === "LLMDecisionMade");
    const evidence = h.registry.evidenceLog().filter((e) => e.outcome === "decided");
    expect(stored.map((e) => e.payload.provider).sort()).toEqual(["anthropic-messages", "openai-responses"]); // looks live
    const marker = /simulat|inject|offline|fixture|test-?transport|synthetic/i;
    const marked = [...stored.map((e) => JSON.stringify(e.payload)), ...evidence.map((e) => JSON.stringify(e))].some((s) => marker.test(s));
    expect(marked).toBe(true);
  });

  it("[GAP] the readiness report never states at the top level that every PASS is an offline simulation", async () => {
    const report = JSON.parse(readFileSync(join(process.cwd(), "experiments/gate-a-provider-readiness/reports/gate-a-readiness-report.json"), "utf8")) as Record<string, unknown>;
    const topLevel = JSON.stringify(Object.fromEntries(Object.entries(report).filter(([k]) => k !== "results")));
    expect(topLevel).toMatch(/offline|simulat/i);
  });

  it("[GAP] the readiness report's sourceSha is a hard-coded literal in runner.ts, so a report regenerated on any later commit still names the old one", async () => {
    const runner = readFileSync(join(process.cwd(), "experiments/gate-a-provider-readiness/src/runner.ts"), "utf8");
    expect(runner).not.toMatch(/SOURCE_SHA\s*=\s*"[0-9a-f]{40}"/);
  });
});
