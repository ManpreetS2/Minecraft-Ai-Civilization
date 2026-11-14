import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CitizenProviderRegistry, createJsonFileCitizenSessionStore } from "./citizen-registry.js";
import {
  OFFLINE_2V2_ASSIGNMENTS,
  createScriptedClaudeTransport,
  createScriptedOpenAiFetch,
} from "./offline-fixture.js";
import { PaidRequestGate, PAID_RUN_APPROVAL_ENV } from "./paid-request-gate.js";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const prompt = (citizenName: string) => ({
  citizenName,
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
});
function path() {
  const d = mkdtempSync(join(tmpdir(), "owner-recovery-"));
  dirs.push(d);
  return join(d, "sessions.json");
}
function build(file: string, runId: string, reference: string) {
  const store = createJsonFileCitizenSessionStore(file);
  const gate = PaidRequestGate.fromApproval(
    {
      runId,
      ownerApprovalReference: reference,
      maxRequests: 20,
      expiresAt: "2099-01-01T00:00:00.000Z",
    },
    { store, env: { [PAID_RUN_APPROVAL_ENV]: runId } },
  );
  const wire = createScriptedOpenAiFetch(() => ({}));
  const registry = new CitizenProviderRegistry({
    runId,
    gate,
    store,
    assignments: OFFLINE_2V2_ASSIGNMENTS,
    experiment: { maxConcurrency: 4, maxRequestsPerRun: 8, spendAllowanceUsd: 1 },
    allowPaidRequests: true,
    resolveSecret: (ref) =>
      ref.env.includes("CLAUDE") ? `sk-ant-api03-offline-${ref.env}` : `sk-proj-offline-${ref.env}`,
    fetchImpl: wire.fetchImpl,
    claudeTransportFor: () => createScriptedClaudeTransport(() => ({})),
  });
  return { registry, gate, store, wire };
}
it("a new authorized run recovers in place, retaining old revoke, citizen identity and cumulative spend", async () => {
  const file = path();
  const old = build(file, "old-run", "old-approval");
  await old.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  const before = old.registry.accounting().experiment;
  expect(old.gate.revoke("manager-stop").persisted).toBe(true);
  old.registry.closeAll();
  const history = readFileSync(`${file}.approvals.json`, "utf8");
  const next = build(file, "new-run", "new-approval");
  expect(next.registry.accounting().experiment.requestsUsed).toBe(before.requestsUsed);
  expect(next.registry.accounting().experiment.spendUsd).toBe(before.spendUsd);
  await next.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  expect(next.wire.calls).toHaveLength(1);
  expect(next.registry.accounting().experiment.requestsUsed).toBe(before.requestsUsed + 1);
  const all = JSON.parse(readFileSync(`${file}.approvals.json`, "utf8"));
  const prior = JSON.parse(history);
  expect(all[JSON.stringify(["old-run", "old-approval"])]).toEqual(
    prior[JSON.stringify(["old-run", "old-approval"])],
  );
  const replay = build(file, "old-run", "old-approval");
  await expect(replay.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
  expect(replay.wire.calls).toHaveLength(0);
  next.registry.closeAll();
  replay.registry.closeAll();
});
it.each([
  ["old-run", "fresh-ref"],
  ["fresh-run", "old-ref"],
])("requires BOTH a new run and a new grant (%s/%s)", async (run, ref) => {
  const file = path();
  const old = build(file, "old-run", "old-ref");
  old.gate.revoke("manager-stop");
  old.registry.closeAll();
  const next = build(file, run, ref);
  await expect(next.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
  expect(next.wire.calls).toHaveLength(0);
});
it("a second stop is scoped to the new grant while both original audit records remain", async () => {
  const file = path();
  const old = build(file, "first-run", "first-ref");
  old.gate.revoke("manager-stop");
  old.registry.closeAll();
  const next = build(file, "second-run", "second-ref");
  await next.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  expect(next.gate.revoke("manager-stop-again").persisted).toBe(true);
  next.registry.closeAll();
  const all = JSON.parse(readFileSync(`${file}.approvals.json`, "utf8"));
  expect(all[JSON.stringify(["first-run", "first-ref"])].revocation.reason).toBe("manager-stop");
  expect(all[JSON.stringify(["second-run", "second-ref"])].revocation.reason).toBe(
    "manager-stop-again",
  );
  const again = build(file, "third-run", "third-ref");
  await again.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  expect(again.wire.calls).toHaveLength(1);
  for (const [run, ref] of [
    ["first-run", "first-ref"],
    ["second-run", "second-ref"],
  ]) {
    const replay = build(file, run!, ref!);
    await expect(replay.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
  }
});
it("new authorization does not reset a cumulative budget ceiling", async () => {
  const file = path();
  const old = build(file, "limit-old", "limit-ref-old");
  for (let i = 0; i < 8; i++) await old.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  old.gate.revoke("manager-stop");
  old.registry.closeAll();
  const next = build(file, "limit-new", "limit-ref-new");
  await expect(next.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
  expect(next.registry.accounting().experiment.requestsUsed).toBe(8);
  expect(next.wire.calls).toHaveLength(0);
});
it("unresolved accounting closure survives a genuinely new authorization", async () => {
  const file = path();
  const old = build(file, "unknown-old", "unknown-ref-old");
  await old.registry.providerFor("gpt-a").decide(prompt("GPT-A"));
  const env = old.store.loadEnvelope!()!;
  old.store.saveEnvelope!({ ...env, closedReason: "usage unknown: owner reconciliation required" });
  old.registry.closeAll();
  const next = build(file, "unknown-new", "unknown-ref-new");
  await expect(next.registry.providerFor("gpt-a").decide(prompt("GPT-A"))).rejects.toThrow();
  expect(next.wire.calls).toHaveLength(0);
});
