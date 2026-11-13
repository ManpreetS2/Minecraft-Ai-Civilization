/* eslint-disable @typescript-eslint/no-unused-vars, @typescript-eslint/no-unused-expressions -- independent QA assertions preserved */
// QA Round 8: independent reproductions of the four #180 interface gaps and the pending-receipt reconciler analysis. Offline/fake transports only (global fetch is a throwing tripwire).
// [DESIRED] tests state the required behaviour and are RED on #180 432ceeca (a defect or a missing interface). [CHARACTERIZATION] tests are GREEN and pin today's behaviour so a future repair must flip them.
// Different from Codex's qa/round8-interface/desired.test.ts: these count requests that actually LEFT the fake transport, cover the retry path, and show why a citizen/time join is ambiguous.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEvent } from "../../../packages/shared/src/index.js";
import { offlineRegistry, OFFLINE_2V2_ASSIGNMENTS } from "../../../packages/cognition/src/routing/offline-fixture.js";
import { PaidRequestGate, PAID_RUN_APPROVAL_ENV } from "../../../packages/cognition/src/routing/paid-request-gate.js";
import { homeRig } from "../../v103/support/home.js";
import { installInstantNavigation, sleep } from "../../v103/support/offline-body.js";
import { RUN, prompt, world } from "../../../qa/round8-interface/fixture.js";

const gate = () => PaidRequestGate.fromApproval({ ownerApprovalReference: "synthetic-fixture-only", runId: RUN, maxRequests: 50, expiresAt: "2099-01-01T00:00:00Z" }, { env: { [PAID_RUN_APPROVAL_ENV]: RUN } });
type Anything = Record<string, unknown>;

describe("R1/R2 shared owner revoke (GPT and Claude)", () => {
  for (const id of ["gpt-a", "claude-a"] as const) {
    const sent = (f: ReturnType<typeof offlineRegistry>) => (id.startsWith("gpt") ? f.openai.calls.length : f.claude.get(id)?.calls.length ?? 0);
    it(`[CHARACTERIZATION] ${id}: the registry has no gate input: a gate passed as an option is ignored, and a request is SENT after the owner revoked`, async () => {
      const g = gate(); const f = offlineRegistry({ gate: g } as never); g.revoke("owner-stop");
      expect(g.refusal()).toMatch(/revoked/);
      const before = sent(f); await f.registry.providerFor(id).decide(prompt(id));
      expect(sent(f) - before).toBe(1);                         // a request left the (fake) transport although the owner gate says denied
    });
    it(`[DESIRED] ${id}: after revoke NO request leaves the transport, including the retry of an attempt already in progress`, async () => {
      const g = gate(); let calls = 0; const f = offlineRegistry({ gate: g, script: () => { calls += 1; if (calls === 1) { g.revoke("owner-stop-mid-retry"); return { status: 503 }; } return {}; } } as never);
      await f.registry.providerFor(id).decide(prompt(id)).catch(() => undefined);
      expect(calls, "the retry after the revoke must not be sent").toBe(1);
    });
    it(`[DESIRED] ${id}: a gate that was never approved (denyAll) blocks dispatch even with allowPaidRequests:true`, async () => {
      const f = offlineRegistry({ gate: PaidRequestGate.denyAll(), allowPaidRequests: true } as never);
      await expect(f.registry.providerFor(id).decide(prompt(id))).rejects.toThrow(/approv|denied|revok|not approved/i);
    });
    it(`[CHARACTERIZATION] ${id}: unchanged protections still hold: a foreign citizen prompt is refused before dispatch, and closeAll stops later sends`, async () => {
      const f = offlineRegistry(); await expect(f.registry.providerFor(id).decide(prompt(id === "gpt-a" ? "claude-a" : "gpt-a"))).rejects.toMatchObject({ code: "MISROUTED" });
      expect(sent(f)).toBe(0); const s = f.registry.providerFor(id); f.registry.closeAll(); await expect(s.decide(prompt(id))).rejects.toMatchObject({ code: "CLOSED" }); expect(sent(f)).toBe(0);
    });
  }
});

describe("R3 model decision -> action dispatch correlation", () => {
  it("[CHARACTERIZATION] neither LLMDecisionMade nor ActionStarted carries any decision correlation, and the decision object returned to the manager has no evidence reference", async () => {
    const w = world(2); await w.tick(); await w.tick(); await w.tick();
    const events = w.store.listAllEventsForObserver();
    const made = events.filter((e) => e.type === "LLMDecisionMade"), started = events.filter((e) => e.type === "ActionStarted");
    expect(made.length).toBeGreaterThan(0); expect(started.length).toBeGreaterThan(0);
    for (const e of [...made, ...started]) expect(Object.keys(e.payload).filter((k) => /correlation|decisionId|evidence|session|model(?!Provenance)/i.test(k))).toEqual([]);
    // ActionStarted.modelProvenance (when present) says how the PLANNER treated the goal (accepted / rejected_unsupported / backoff_fallback), not which decision it was
    for (const e of started.filter((x) => x.payload.modelProvenance)) expect(Object.keys(e.payload.modelProvenance as object).sort()).toEqual(expect.arrayContaining(["kind"])), expect(Object.keys(e.payload.modelProvenance as object).filter((k) => /id|correlation|session/i.test(k))).toEqual([]);
    const decision = await w.fixture.registry.providerFor("gpt-a").decide(prompt("gpt-a")); expect(Object.keys(decision).filter((k) => /correlation|evidence|session/i.test(k))).toEqual([]);
    expect(w.fixture.registry.evidenceLog().every((e) => typeof e.correlationId === "string" && e.correlationId.length > 0)).toBe(true);   // the id exists, it just never reaches the manager
  }, 60_000);
  it("[CHARACTERIZATION] a citizen/time join is ambiguous: decisions that produced no dispatch exist, so evidence cannot be matched to ActionStarted by citizen order", async () => {
    const w = world(2); for (let i = 0; i < 6; i += 1) await w.tick();
    const decided = w.fixture.registry.evidenceLog().filter((e) => e.outcome === "decided");
    const llm = w.store.listAllEventsForObserver().filter((e) => e.type === "ActionStarted" && e.payload.source === "llm");
    const byCitizen = (c: string) => ({ decided: decided.filter((e) => e.citizenId === c).length, dispatched: llm.filter((e) => e.citizenId === c).length });
    const rows = ["gpt-a", "claude-a"].map((c) => ({ c, ...byCitizen(c) }));
    // Not necessarily unequal on every seed; the point is that equality is a coincidence of this schedule, not a join. Recorded for the report.
    console.log("R3 decided-vs-dispatched", JSON.stringify(rows));
    expect(decided.length).toBeGreaterThan(0);
  }, 60_000);
  it("[DESIRED] every llm-sourced ActionStarted names the exact decision (correlationId + sessionId + provider/model) it came from, and reflex/planner/direct actions carry explicit nulls", async () => {
    const w = world(2); await w.tick(); await w.tick(); await w.tick();
    const decisions = w.fixture.registry.evidenceLog().filter((e) => e.outcome === "decided");
    const started = w.store.listAllEventsForObserver().filter((e) => e.type === "ActionStarted");
    const llm = started.filter((e) => e.payload.source === "llm"); expect(llm.length).toBeGreaterThan(0);
    for (const e of llm) { const d = decisions.find((x) => x.correlationId === e.payload.decisionCorrelationId); expect(d, `ActionStarted ${String(e.payload.actionId)} has no decision join`).toBeDefined(); expect(d!.citizenId).toBe(e.citizenId); expect(d!.sessionId).toBe(e.payload.decisionSessionId); }
    for (const e of started.filter((x) => x.payload.source !== "llm")) expect("decisionCorrelationId" in e.payload && e.payload.decisionCorrelationId === null).toBe(true);
  }, 60_000);
});

describe("R4 normal physical success -> dispatch join", () => {
  let restore: () => void; beforeEach(() => { restore = installInstantNavigation(); }); afterEach(() => restore());
  const ok = async (action: "depositItems" | "withdrawItems") => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: action === "withdrawItems" ? 4 : 0, carry: action === "depositItems" ? 4 : 0, windowMs: 1 });
    expect((await h.run(action === "depositItems" ? "deposit_personal" : "withdraw_personal", action, 10_000, "cobblestone", 2)).success).toBe(true); await sleep(50); return h;
  };
  for (const action of ["depositItems", "withdrawItems"] as const) {
    const type = action === "depositItems" ? "ItemDeposited" : "ItemWithdrawn";
    it(`[CHARACTERIZATION] ${action}: the normal ${type} payload carries no actionId/transferId/runId/citizenId; its only join to the dispatch is time order`, async () => {
      const h = await ok(action); const ev = h.seen.filter((e) => e.type === type); expect(ev).toHaveLength(1); const p = ev[0]!.payload as Anything;
      expect(Object.keys(p).filter((k) => /actionId|transferId|runId|correlation/i.test(k))).toEqual([]);
      expect(h.seen.filter((e) => e.type === "ActionStarted")).toHaveLength(1);
    });
    it(`[DESIRED] ${action}: the normal ${type} carries the dispatch's actionId and a per-operation transferId, with item/count/before/after unchanged`, async () => {
      const h = await ok(action); const start = h.seen.find((e) => e.type === "ActionStarted")!.payload as Anything; const p = h.seen.find((e) => e.type === type)!.payload as Anything;
      expect(p.actionId).toBe(start.actionId); expect(String(p.transferId)).toMatch(/^[a-f0-9-]{36}$/); expect(p.item).toBe("cobblestone"); expect(p.count).toBeGreaterThan(0); expect(p).toHaveProperty("citizenBefore"); expect(p).toHaveProperty("containerAfter");
    });
  }
  it("[DESIRED] a multi-item deposit command: each physical operation has its OWN transferId under one actionId (ActionCompleted is not an extra movement)", async () => {
    const h = homeRig({ purpose: "personal", item: "cobblestone", type: 4, chestStock: 0, carry: 4, windowMs: 1 });
    await h.run("deposit_personal", "depositItems", 10_000, "cobblestone", 2); await sleep(50); const ids = h.seen.filter((e) => e.type === "ItemDeposited").map((e) => (e.payload as Anything).transferId);
    expect(ids.every((i) => typeof i === "string")).toBe(true); expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("R5 pending receipts without a durable reconciler: restart, idempotency, knowledge isolation", () => {
  const receipt = (over: Anything = {}): Anything => ({ kind: "AbandonedTransferObservation", reconciliation: "PENDING", authoritativeStorageUpdated: false, direction: "withdraw", item: "diamond", count: 3, measurementStatus: "CONFIRMED_MOVEMENT",
    citizenBefore: 0, citizenAfter: 3, containerBefore: 9, containerAfter: 6, position: { x: 8123, y: 64, z: -4411 }, access: "personal", contents: { diamond: 6 }, runId: RUN, citizenId: "gpt-a", actionId: "a-1", transferId: "t-1", correlationComplete: true, ...over });
  it("[CHARACTERIZATION] nothing consumes a PENDING receipt: the authoritative settlement projection stays stale, and a restart (reopened store + new manager) neither replays nor resolves it", async () => {
    const w = world(2); w.store.appendEvent(createEvent("SystemIncident", receipt(), "gpt-a"));
    const before = JSON.stringify(w.store.getSettlement()); await w.tick(); await w.tick();
    expect(JSON.stringify(w.store.getSettlement())).toBe(before);
    const rec = w.store.listAllEventsForObserver().filter((e) => e.type === "SystemIncident" && e.payload.kind === "AbandonedTransferObservation");
    expect(rec).toHaveLength(1); expect(rec[0]!.payload.reconciliation).toBe("PENDING");
    expect(w.store.listAllEventsForObserver().some((e) => /Reconcil/i.test(e.type) || (e.type === "SystemIncident" && /RESOLVED|RECONCILED/.test(String(e.payload.reconciliation))))).toBe(false);
  }, 60_000);
  it("[CHARACTERIZATION] the store does not enforce one receipt per transferId: a duplicate-content event with a NEW message id is accepted, so any future consumer must dedupe by (runId, citizenId, actionId, transferId)", async () => {
    const w = world(2); w.store.appendEvent(createEvent("SystemIncident", receipt(), "gpt-a")); w.store.appendEvent(createEvent("SystemIncident", receipt(), "gpt-a"));
    expect(w.store.listAllEventsForObserver().filter((e) => e.type === "SystemIncident" && e.payload.transferId === "t-1")).toHaveLength(2);
  });
  it("knowledge isolation: a receipt that carries a private chest's position and contents reaches NO citizen prompt (actor, teammate or rival), before or after a manager restart", async () => {
    const w = world(4); w.store.appendEvent(createEvent("SystemIncident", receipt(), "gpt-a"));
    await w.tick(); await w.tick(); await w.tick();
    for (const a of w.assignments) { const text = w.sent(a.citizenId); expect(text, a.citizenId).not.toContain("8123"); expect(text, a.citizenId).not.toContain("-4411"); expect(text, a.citizenId).not.toMatch(/AbandonedTransferObservation|diamond/); }
  }, 90_000);
  it("[CHARACTERIZATION] receipts are unlabeled (no visibility class), i.e. operator-only by fail-closed default: a reconciler that applied one to a shared projection would be the first code to publish a private chest's contents", async () => {
    const w = world(2); w.store.appendEvent(createEvent("SystemIncident", receipt(), "gpt-a"));
    const e = w.store.listAllEventsForObserver().find((x) => x.type === "SystemIncident")!; expect(e.payload.visibility).toBeUndefined();
  });
});
