import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CognitionPrompt } from "../schema.js";
import { createInMemoryCitizenSessionStore, createJsonFileCitizenSessionStore } from "./citizen-registry.js";
import { OFFLINE_2V2_ASSIGNMENTS, offlineRegistry } from "./offline-fixture.js";
import {
  formatProviderPreflightReport,
  LIVE_SMOKE_MAX_SPEND_USD,
  parseCitizenAssignments,
  preflightCitizenAssignments,
  runLiveSmoke,
  validateProviderReadinessPreflight,
} from "./preflight.js";
import { PAID_RUN_APPROVAL_ENV, type PaidRequestApproval } from "./paid-request-gate.js";

/** Offline only: scripted replies and synthetic credentials. No real provider is contacted. */
const prompt = (name: string): CognitionPrompt => ({ citizenName: name, inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [] });
const nameOf = (id: string) => OFFLINE_2V2_ASSIGNMENTS.find((a) => a.citizenId === id)!.citizenName;

const networkGuard = vi.fn(() => {
  throw new Error("real network reached");
});
const dirs: string[] = [];
beforeEach(() => vi.stubGlobal("fetch", networkGuard));
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(networkGuard).not.toHaveBeenCalled();
});

describe("preflight source provenance", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));

  it("serializes the executing checkout identity in fake-live CLI output", () => {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim());
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/provider-preflight.ts", "--fake-live", "--json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, SOURCE_SHA: "", GIT_DIR: join(root, "unrelated.git") },
    });

    expect(run.status, run.stderr).toBe(1);
    const report = JSON.parse(run.stdout);
    expect(report).toMatchObject({
      sourceSha: sha,
      provenance: dirty ? "git_dirty" : "git_verified",
      isGitVerified: !dirty,
      dirty,
      environment: "offline_simulated",
      dryRun: true,
      syntheticFixtures: true,
      ready: false,
    });
    expect(formatProviderPreflightReport(report)).toContain(`Source:      ${sha} (${report.provenance})`);
  });

  it("reports unknown when Git is unavailable and SOURCE_SHA is invalid", () => {
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/provider-preflight.ts", "--json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: "", SOURCE_SHA: "0".repeat(40) },
    });

    expect(run.status, run.stderr).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      sourceSha: "unknown",
      provenance: "unknown",
      isGitVerified: false,
      environment: "offline_simulated",
      ready: false,
    });
  });
});

describe("assignment configuration", () => {
  const valid = JSON.stringify(OFFLINE_2V2_ASSIGNMENTS);

  it("parses a complete assignment list", () => {
    expect(parseCitizenAssignments(valid)).toEqual(OFFLINE_2V2_ASSIGNMENTS);
  });

  it.each([
    ["a misspelled limit", { limits: { maxRequest: 1 } }],
    ["an unknown field", { apiKey: "sk-literal" }],
    ["a credential value instead of a name", { credential: { env: "sk-literal-secret" } }],
    ["a paid fallback", { fallback: { kind: "openai" } }],
    ["an unknown family", { family: "gemini" }],
    ["unbounded retries", { maxRetries: 9 }],
    ["fractional tokens", { maxOutputTokens: 1.5 }],
  ])("rejects %s", (_name, over) => {
    const bad = [{ ...OFFLINE_2V2_ASSIGNMENTS[0]!, ...over }];
    expect(() => parseCitizenAssignments(JSON.stringify(bad))).toThrow();
  });

  it("rejects empty and malformed input", () => {
    expect(() => parseCitizenAssignments("[]")).toThrow();
    expect(() => parseCitizenAssignments("not json")).toThrow();
  });
});

describe("configuration preflight", () => {
  const present = (ref: { env: string }) => (ref.env.includes("CLAUDE") ? "sk-ant-api03-synthetic-secret-value" : "synthetic-secret-value");

  it("by default reports not ready, with paid requests disabled, and sends nothing", () => {
    const report = preflightCitizenAssignments({ assignments: OFFLINE_2V2_ASSIGNMENTS, resolveSecret: () => undefined });
    expect(report).toMatchObject({ ready: false, paidRequestsDisabled: true });
    expect(report.problems).toContain("paid requests are disabled");
    expect(report.problems).toContain("gpt-a: credential KEY_GPT_A is not set");
    expect(report.problems).toContain("claude-a: no Claude transport is available");
    expect(report.citizens.every((c) => !c.credentialPresent)).toBe(true);
  });

  it("is ready only when every requirement is met, and never echoes a credential", () => {
    const report = preflightCitizenAssignments({ assignments: OFFLINE_2V2_ASSIGNMENTS, resolveSecret: present, allowPaidRequests: true, hasClaudeTransport: true });
    expect(report).toEqual({
      ready: true,
      problems: [],
      paidRequestsDisabled: false,
      citizens: OFFLINE_2V2_ASSIGNMENTS.map((a) => ({ citizenId: a.citizenId, family: a.family, model: a.model, credentialPresent: true })),
    });
    expect(JSON.stringify(report)).not.toContain("synthetic-secret-value");
  });

  it.each([
    ["a subscription OAuth token", "sk-ant-oat01-synthetic"],
    ["an admin key", "sk-ant-admin01-synthetic"],
    ["some other value", "not-a-key"],
  ])("rejects %s for a Claude citizen without echoing it", (_name, value) => {
    const report = preflightCitizenAssignments({ assignments: OFFLINE_2V2_ASSIGNMENTS, resolveSecret: (ref) => (ref.env.includes("CLAUDE") ? value : "gpt-key"), allowPaidRequests: true, hasClaudeTransport: true });
    expect(report.ready).toBe(false);
    expect(report.problems).toContain("claude-a: credential KEY_CLAUDE_A is not a Claude Console API key");
    expect(JSON.stringify(report)).not.toContain(value);
  });

  it("names bad models, duplicates and a missing family", () => {
    const gptOnly = [OFFLINE_2V2_ASSIGNMENTS[0]!, OFFLINE_2V2_ASSIGNMENTS[0]!, { ...OFFLINE_2V2_ASSIGNMENTS[1]!, model: "gpt-unknown" }];
    const { problems } = preflightCitizenAssignments({ assignments: gptOnly, resolveSecret: present, allowPaidRequests: true });
    expect(problems).toEqual(
      expect.arrayContaining([
        "gpt-a: assigned twice",
        "gpt-b: 'gpt-unknown' is not an allowed gpt model",
        "the experiment needs at least one GPT and one Claude citizen",
      ]),
    );
  });
});

describe("live smoke interface, driven offline", () => {
  const smallBudget = { maxConcurrency: 4, maxRequestsPerRun: 8, spendAllowanceUsd: 0.1 };
  const approval = { ownerApprovalReference: "owner-approval-synthetic", runId: "offline-run", maxSpendUsd: 0.1 };

  it("makes one attributed decision per citizen with an approval, inside the ceiling", async () => {
    const fixture = offlineRegistry({ experiment: smallBudget, script: () => ({ goal: "explore" }) });
    const result = await runLiveSmoke({ registry: fixture.registry, runId: "offline-run", authorization: approval, promptFor: (id) => prompt(nameOf(id)) });
    expect(result.citizens.map((c) => [c.citizenId, c.ok, c.goal])).toEqual(OFFLINE_2V2_ASSIGNMENTS.map((a) => [a.citizenId, true, "explore"]));
    for (const assignment of OFFLINE_2V2_ASSIGNMENTS) expect(result.accounting.citizens[assignment.citizenId]!.requests).toBe(1);
    expect(result.accounting.experiment.spendUsd).toBeLessThanOrEqual(0.1);
    expect(result.ownerApprovalReference).toBe("owner-approval-synthetic");
  });

  it("one failing citizen is reported, and the others still complete", async () => {
    const fixture = offlineRegistry({ experiment: smallBudget, script: (c) => (c === "claude-a" ? { status: 401 } : {}) });
    const result = await runLiveSmoke({ registry: fixture.registry, runId: "offline-run", authorization: approval, promptFor: (id) => prompt(nameOf(id)) });
    expect(result.citizens.filter((c) => !c.ok).map((c) => c.citizenId)).toEqual(["claude-a"]);
  });

  it.each([
    ["no approval", undefined, /no owner approval/],
    ["a blank approval", { ...approval, ownerApprovalReference: "  " }, /no owner approval/],
    ["another run's approval", { ...approval, runId: "other-run" }, /different run/],
    ["a ceiling above the limit", { ...approval, maxSpendUsd: LIVE_SMOKE_MAX_SPEND_USD + 0.01 }, /smoke ceiling/],
    ["a NaN ceiling", { ...approval, maxSpendUsd: Number.NaN }, /smoke ceiling/],
    ["an experiment allowance above the approved ceiling", { ...approval, maxSpendUsd: 0.05 }, /allowance is above/],
  ])("refuses with %s and sends nothing", async (_name, authorization, message) => {
    const fixture = offlineRegistry({ experiment: smallBudget });
    await expect(runLiveSmoke({ registry: fixture.registry, runId: "offline-run", authorization, promptFor: (id) => prompt(nameOf(id)) })).rejects.toThrow(message);
    expect(fixture.openai.calls).toEqual([]);
    expect(fixture.registry.accounting().experiment.requestsUsed).toBe(0);
  });

  it("refuses a registry that has already been used, so an approval covers one check", async () => {
    const fixture = offlineRegistry({ experiment: smallBudget });
    await runLiveSmoke({ registry: fixture.registry, runId: "offline-run", authorization: approval, promptFor: (id) => prompt(nameOf(id)) });
    await expect(runLiveSmoke({ registry: fixture.registry, runId: "offline-run", authorization: approval, promptFor: (id) => prompt(nameOf(id)) })).rejects.toThrow(/already been used/);
  });
});

describe("failure injection in session persistence", () => {
  it("a corrupt session file stops startup rather than resetting spending", () => {
    const dir = mkdtempSync(join(tmpdir(), "citizen-preflight-"));
    dirs.push(dir);
    const file = join(dir, "sessions.json");
    writeFileSync(file, "{ not json");
    expect(() => offlineRegistry({ store: createJsonFileCitizenSessionStore(file) })).toThrow();
  });

  it("corrupt accounting in a readable session file stops startup", () => {
    const store = createInMemoryCitizenSessionStore();
    offlineRegistry({ store });
    const record = store.load("gpt-a")!;
    store.save({ ...record, account: { ...record.account, estimatedSpendUsd: Number.NaN } });
    expect(() => offlineRegistry({ store })).toThrow();
  });
});

describe("validateProviderReadinessPreflight", () => {
  const runId = "test-readiness-run-01";
  const validApproval: PaidRequestApproval = {
    ownerApprovalReference: "AUTH-REF-12345",
    runId,
    maxRequests: 20,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };

  const validAssignments = [
    {
      citizenId: "gpt-a",
      citizenName: "GPT_A",
      family: "gpt" as const,
      model: "gpt-4o-mini",
      credential: { env: "KEY_GPT_A" },
      timeoutMs: 10_000,
      maxInputTokens: 16_000,
      maxOutputTokens: 256,
      maxRetries: 1,
    },
    {
      citizenId: "claude-a",
      citizenName: "Claude_A",
      family: "claude" as const,
      model: "claude-haiku-5-5",
      credential: { env: "KEY_CLAUDE_A" },
      timeoutMs: 10_000,
      maxInputTokens: 16_000,
      maxOutputTokens: 256,
      maxRetries: 1,
    },
  ];

  const validEnv: Record<string, string> = {
    [PAID_RUN_APPROVAL_ENV]: runId,
    KEY_GPT_A: "sk-proj-valid-fake-openai-platform-key",
    KEY_CLAUDE_A: "sk-ant-api03-valid-fake-claude-console-key",
  };

  it("by default fails closed as NOT_APPROVED with paid requests unapproved", () => {
    const report = validateProviderReadinessPreflight({
      assignments: validAssignments,
    });

    expect(report.ready).toBe(false);
    expect(report.verdict).toBe("NOT_APPROVED");
    expect(report.gate.approved).toBe(false);
    expect(report.gate.approvalPresent).toBe(false);
    expect(report.problems).toContain(
      "Run approval is absent by default (paid requests require explicit owner authorization via PaidRequestApproval)",
    );
  });

  it("succeeds with READY when valid approval, distinct citizens, and persistent store are provided", () => {
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: validAssignments,
      approval: validApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
      maxConcurrency: 2,
    });

    expect(report.ready).toBe(true);
    expect(report.verdict).toBe("READY");
    expect(report.problems).toEqual([]);
    expect(report.gate.approved).toBe(true);
    expect(report.gate.runIdMatches).toBe(true);
    expect(report.gate.expired).toBe(false);
    expect(report.revocation.revocationFunctional).toBe(true);
    expect(report.environment).toBe("offline_simulated");
    expect(report.disclaimer).toMatch(/does NOT demonstrate or claim a completed live Paper Minecraft trial/);
  });

  it("fails closed with BLOCKED if a citizen ID or name is duplicated", () => {
    const dup = [
      validAssignments[0]!,
      { ...validAssignments[1]!, citizenId: "gpt-a" },
    ];
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: dup,
      approval: validApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.verdict).toBe("BLOCKED");
    expect(report.problems).toContain("gpt-a: duplicate citizen ID");
  });

  it("fails closed if two citizens share the same credential environment variable", () => {
    const sharedCred = [
      validAssignments[0]!,
      { ...validAssignments[1]!, credential: { env: "KEY_GPT_A" } },
    ];
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: sharedCred,
      approval: validApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.problems).toContain("claude-a: shares credential environment variable KEY_GPT_A with another citizen");
  });

  it("fails closed if all citizens belong to only one family", () => {
    const gptOnly = [
      validAssignments[0]!,
      { ...validAssignments[0]!, citizenId: "gpt-b", citizenName: "GPT_B", credential: { env: "KEY_GPT_B" } },
    ];
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: gptOnly,
      approval: validApproval,
      env: { ...validEnv, KEY_GPT_B: "sk-proj-second-key" },
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.problems).toContain("Preflight requires at least one GPT and one Claude citizen for separate dual-family validation");
  });

  it("enforces explicit reasoning effort for gpt-6-luna", () => {
    const lunaNoEffort = [
      { ...validAssignments[0]!, model: "gpt-6-luna", effort: undefined },
      validAssignments[1]!,
    ];
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: lunaNoEffort,
      approval: validApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.problems).toContain("gpt-a: gpt-6-luna requires an explicit reasoning effort");
  });

  it("rejects non-platform credentials without printing secret values", () => {
    const badSecret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.browser-jwt-token";
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: validAssignments,
      approval: validApproval,
      env: { ...validEnv, KEY_GPT_A: badSecret },
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.problems).toContain("gpt-a: credential KEY_GPT_A does not match required OpenAI Platform API key format");
    expect(JSON.stringify(report)).not.toContain(badSecret);
  });

  it("fails closed if approval has expired", () => {
    const expiredApproval: PaidRequestApproval = {
      ...validApproval,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: validAssignments,
      approval: expiredApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.gate.expired).toBe(true);
    expect(report.problems.some((p) => p.includes("the approval has expired"))).toBe(true);
  });

  it("fails closed if CIV_APPROVE_PAID_RUN does not match approval.runId", () => {
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: validAssignments,
      approval: validApproval,
      env: { ...validEnv, [PAID_RUN_APPROVAL_ENV]: "some-other-run" },
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    expect(report.ready).toBe(false);
    expect(report.gate.runIdMatches).toBe(false);
    expect(report.problems.some((p) => p.includes("CIV_APPROVE_PAID_RUN does not name this run"))).toBe(true);
  });

  it("formats human-readable report without leaking secrets", () => {
    const report = validateProviderReadinessPreflight({
      runId,
      assignments: validAssignments,
      approval: validApproval,
      env: validEnv,
      sessionStore: createInMemoryCitizenSessionStore(),
      spendAllowanceUsd: 1.0,
      maxRequestsPerRun: 20,
    });

    const formatted = formatProviderPreflightReport(report);
    expect(formatted).toContain("Provider Readiness Offline Preflight Assessment");
    expect(formatted).toContain("Verdict:     READY");
    expect(formatted).toContain("offline_simulated (Offline verification)");
    expect(formatted).not.toContain(validEnv.KEY_GPT_A);
    expect(formatted).not.toContain(validEnv.KEY_CLAUDE_A);
  });
});
