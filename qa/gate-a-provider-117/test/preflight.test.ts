import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createInMemoryCitizenSessionStore,
  PAID_RUN_APPROVAL_ENV,
  validateProviderReadinessPreflight,
  type CitizenAssignment,
  type ProviderPreflightOptions,
} from "../../../packages/cognition/src/routing/index.js";

/**
 * Independent audit of Gemini's provider preflight, PR #114 (d76590738b8a2771dab1a2d4611cb811b6920420), run on the PR #117 tree
 * (33e43b196a299d9b55c701868b6626e419fe5664). OFFLINE. The CLI is run as a subprocess under a preload that records and blocks every
 * network/DNS attempt. Secrets here are synthetic sentinels. [RED] = fails on purpose (ordinary assertion).
 */
const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "../../.."));
const GUARD = join(dirname(fileURLToPath(import.meta.url)), "net-guard.cjs");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "pf117-"))); dirs.push(d); return d; };

const GPT_KEY = "sk-proj-QA-SENTINEL-SECRET-GPT-0000";
const CLAUDE_KEY = "sk-ant-api03-QA-SENTINEL-SECRET-CLAUDE-0000";
const base = (over: Partial<CitizenAssignment> = {}): CitizenAssignment[] => [
  { citizenId: "gpt-a", citizenName: "GPT_A", family: "gpt", model: "gpt-4o-mini", credential: { env: "KEY_GPT_A" }, timeoutMs: 15_000, maxInputTokens: 16_000, maxOutputTokens: 256, maxRetries: 1, ...over },
  { citizenId: "claude-a", citizenName: "Claude_A", family: "claude", model: "claude-haiku-5-5", credential: { env: "KEY_CLAUDE_A" }, timeoutMs: 15_000, maxInputTokens: 16_000, maxOutputTokens: 256, maxRetries: 1 },
];
const good = (over: Partial<ProviderPreflightOptions> = {}): ProviderPreflightOptions => {
  const runId = "qa-run-1";
  return {
    runId, assignments: base(),
    approval: { ownerApprovalReference: "QA-REF", runId, maxRequests: 20, expiresAt: new Date(Date.now() + 600_000).toISOString() },
    env: { [PAID_RUN_APPROVAL_ENV]: runId, KEY_GPT_A: GPT_KEY, KEY_CLAUDE_A: CLAUDE_KEY },
    spendAllowanceUsd: 1, maxRequestsPerRun: 20, maxConcurrency: 2, sessionStore: createInMemoryCitizenSessionStore(), ...over,
  };
};

type Cli = { code: number | null; out: string; err: string; net: string[] };
function cli(args: string[], env: Record<string, string> = {}): Promise<Cli> {
  const dir = tmp();
  const log = join(dir, "net.log");
  writeFileSync(log, "");
  return new Promise((resolve) => {
    const guard = GUARD.replace(/\\/g, "/");
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/c", join(ROOT, "node_modules", ".bin", "tsx.cmd"), "scripts/provider-preflight.ts", ...args], {
            cwd: ROOT,
            env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_OPTIONS: `--require ${guard}`, NET_GUARD_LOG: log, ...env },
          })
        : spawn(join(ROOT, "node_modules/.bin/tsx"), ["scripts/provider-preflight.ts", ...args], {
            cwd: ROOT,
            env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_OPTIONS: `--require ${GUARD}`, NET_GUARD_LOG: log, ...env },
          });
    let out = "", err = "";
    child.stdout.on("data", (d: Buffer) => { out += String(d); });
    child.stderr.on("data", (d: Buffer) => { err += String(d); });
    child.on("close", (code) => resolve({ code, out, err, net: readFileSync(log, "utf8").split("\n").filter(Boolean) }));
  });
}

describe("zero network, default deny, fake-live", () => {
  it("N0 CONTROL: the guard is real: a script that tries fetch and a TCP connect under it is blocked and logged", async () => {
    const dir = tmp();
    const log = join(dir, "net.log");
    writeFileSync(log, "");
    const code = await new Promise<number | null>((resolve) => {
      const c = spawn(process.execPath, ["-e", "try{fetch('https://api.openai.com/v1/models')}catch{};try{require('node:net').connect(443,'api.openai.com')}catch{}"], { env: { PATH: process.env.PATH ?? "", NODE_OPTIONS: `--require ${GUARD}`, NET_GUARD_LOG: log } });
      c.on("close", resolve);
    });
    expect(code).toBe(0);
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    expect(lines.some((l) => l.startsWith("fetch"))).toBe(true);
    expect(lines.some((l) => l.startsWith("net.connect"))).toBe(true);
  });

  it("N1 the default (no approval, no credentials in the environment) exits 1, is NOT_APPROVED, and makes zero network or DNS attempts", async () => {
    const r = await cli(["--json"]);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as { ready: boolean; verdict: string };
    expect(report.ready).toBe(false);
    expect(report.verdict).toBe("NOT_APPROVED");
    expect(r.net).toEqual([]);
  }, 60_000);

  it("N2 --fake-live also makes zero network attempts and never prints its synthetic key values", async () => {
    const r = await cli(["--fake-live", "--json"]);
    expect(r.net).toEqual([]);
    expect(r.out + r.err).not.toContain("synthetic-non-secret-preflight-key");
  }, 60_000);

  it("N3 --fake-live is marked offline-simulated and must not report authorized READY", async () => {
    const r = await cli(["--fake-live", "--json"]);
    const report = JSON.parse(r.out) as Record<string, unknown>;
    expect(r.code).not.toBe(0);
    expect(report.ready).toBe(false);
    expect(report.syntheticFixtures).toBe(true);
    expect(String(report.mode)).toMatch(/offline-simulated|offline_simulated/i);
    expect(r.code === 0 && report.ready === true).toBe(false);
  }, 60_000);

  it("N4 a real environment key is read for the run but its value never reaches stdout or stderr", async () => {
    const r = await cli(["--json"], { KEY_GPT_A: GPT_KEY, KEY_CLAUDE_A: CLAUDE_KEY });
    expect(r.out + r.err).not.toContain("QA-SENTINEL-SECRET");
    const report = JSON.parse(r.out) as { citizens: Array<{ credentialPresent: boolean; credentialFormatValid: boolean }> };
    expect(report.citizens.every((c) => c.credentialPresent && c.credentialFormatValid)).toBe(true); // control: the keys WERE read
  }, 60_000);
});

describe("credentials: rejected, not merely masked", () => {
  it("C0 control: both well-formed Platform keys pass and the whole configuration is READY", () => {
    const r = validateProviderReadinessPreflight(good());
    expect(r.problems).toEqual([]);
    expect(r.ready).toBe(true);
  });
  for (const [label, key] of [
    ["a ChatGPT-style JWT", "eyJhbGciOiJSUzI1NiJ9.QA-SENTINEL-SECRET.sig"],
    ["a browser session id", "sess-QA-SENTINEL-SECRET-abcdef"],
    ["a Claude key", "sk-ant-api03-QA-SENTINEL-SECRET-abc"],
    ["a key with surrounding whitespace", " sk-proj-QA-SENTINEL-SECRET-0000 "],
    ["an empty key", ""],
    ["a bare prefix", "sk-"],
  ] as const) {
    it(`C1 GPT credential that is ${label}: ready=false, a problem names the variable, and the value is not printed`, () => {
      const r = validateProviderReadinessPreflight(good({ env: { ...good().env, KEY_GPT_A: key } }));
      expect(r.ready).toBe(false);
      expect(r.problems.join("\n")).toMatch(/KEY_GPT_A/);
      expect(JSON.stringify(r)).not.toContain("QA-SENTINEL-SECRET");
    });
  }
  for (const [label, key] of [["a subscription OAuth token", "sk-ant-oat01-QA-SENTINEL-SECRET"], ["an admin key", "sk-ant-admin01-QA-SENTINEL-SECRET"], ["an OpenAI key", "sk-proj-QA-SENTINEL-SECRET-0000"]] as const) {
    it(`C2 Claude credential that is ${label} is refused`, () => {
      const r = validateProviderReadinessPreflight(good({ env: { ...good().env, KEY_CLAUDE_A: key } }));
      expect(r.ready).toBe(false);
      expect(JSON.stringify(r)).not.toContain("QA-SENTINEL-SECRET");
    });
  }
  it("C3 [RED] a key mistyped into the credential NAME field is printed back in the problem text (secret in a log)", () => {
    const a = base();
    a[0] = { ...a[0]!, credential: { env: "sk-proj-QA-SENTINEL-SECRET-MISTYPED" } };
    const r = validateProviderReadinessPreflight(good({ assignments: a }));
    expect(r.ready).toBe(false);
    expect(JSON.stringify(r)).not.toContain("QA-SENTINEL-SECRET");
    expect(JSON.stringify(r.citizens)).not.toContain("QA-SENTINEL-SECRET");
  });
  it("C4 two citizens sharing one credential variable are refused", () => {
    const a = base();
    a[1] = { ...a[1]!, credential: { env: "KEY_GPT_A" } };
    expect(validateProviderReadinessPreflight(good({ assignments: a })).ready).toBe(false);
  });
});

describe("approval expiry and budget limits", () => {
  const at = (iso: string) => ({ now: () => new Date(iso) });
  it("E1 expiry boundary matches the gate: at exactly expiresAt it is expired and not ready; one ms earlier it is ready", () => {
    const exp = "2030-01-01T00:00:00.000Z";
    const approval = { ownerApprovalReference: "QA", runId: "qa-run-1", maxRequests: 5, expiresAt: exp };
    expect(validateProviderReadinessPreflight(good({ approval, ...at("2029-12-31T23:59:59.999Z") })).ready).toBe(true);
    const r = validateProviderReadinessPreflight(good({ approval, ...at(exp) }));
    expect(r.ready).toBe(false);
    expect(r.gate.expired).toBe(true);
  });
  it("E2 an unparseable expiry, a zero or fractional request ceiling, and a run-id mismatch are each refused", () => {
    const mk = (over: object) => validateProviderReadinessPreflight(good({ approval: { ownerApprovalReference: "QA", runId: "qa-run-1", maxRequests: 5, expiresAt: new Date(Date.now() + 1e6).toISOString(), ...over } }));
    expect(mk({ expiresAt: "soon" }).ready).toBe(false);
    expect(mk({ maxRequests: 0 }).ready).toBe(false);
    expect(mk({ maxRequests: 1.5 }).ready).toBe(false);
    expect(mk({ runId: "another-run" }).ready).toBe(false);
    expect(validateProviderReadinessPreflight(good({ env: { KEY_GPT_A: GPT_KEY, KEY_CLAUDE_A: CLAUDE_KEY } })).ready).toBe(false); // approval variable absent
  });
  for (const [label, value] of [["negative", -1], ["zero", 0], ["NaN", Number.NaN], ["the string 'abc'", "abc" as never]] as const) {
    it(`B1 spendAllowanceUsd ${label} is refused`, () => { expect(validateProviderReadinessPreflight(good({ spendAllowanceUsd: value as number })).ready).toBe(false); });
  }
  it("B2 [RED] a non-numeric string or Infinity is accepted as a budget ceiling (the test is `> 0`): 'READY' with no real ceiling", () => {
    for (const bad of [Number.POSITIVE_INFINITY, "5" as never, 1e12]) {
      expect({ bad: String(bad), ready: validateProviderReadinessPreflight(good({ spendAllowanceUsd: bad as number })).ready }).toEqual({ bad: String(bad), ready: false });
    }
  });
  it("B3 [RED] a request ceiling in the run options that exceeds the owner's approved ceiling is reported READY (the gate would stop at the smaller one)", () => {
    const r = validateProviderReadinessPreflight(good({ maxRequestsPerRun: 1000, approval: { ownerApprovalReference: "QA", runId: "qa-run-1", maxRequests: 5, expiresAt: new Date(Date.now() + 1e6).toISOString() } }));
    expect(r.ready).toBe(false);
  });
});

describe("wrong models and malformed input fail closed", () => {
  it("M1 unknown, retired-alias and cross-family models are refused", () => {
    for (const model of ["gpt-5-turbo-imaginary", "claude-haiku-5-5", ""]) expect(validateProviderReadinessPreflight(good({ assignments: base({ model }) })).ready).toBe(false);
    const a = base(); a[1] = { ...a[1]!, model: "gpt-4o-mini" };
    expect(validateProviderReadinessPreflight(good({ assignments: a })).ready).toBe(false);
  });
  it("M2 gpt-6-luna without an explicit reasoning effort is refused", () => {
    expect(validateProviderReadinessPreflight(good({ assignments: base({ model: "gpt-6-luna" }) })).ready).toBe(false);
  });
  it("M3 one citizen, two GPT citizens, duplicate ids and an empty roster are each refused", () => {
    expect(validateProviderReadinessPreflight(good({ assignments: [base()[0]!] })).ready).toBe(false);
    expect(validateProviderReadinessPreflight(good({ assignments: [base()[0]!, { ...base()[0]!, citizenId: "gpt-b", citizenName: "GPT_B", credential: { env: "KEY_GPT_B" } }] })).ready).toBe(false);
    expect(validateProviderReadinessPreflight(good({ assignments: [base()[0]!, base()[0]!] })).ready).toBe(false);
    expect(validateProviderReadinessPreflight(good({ assignments: [] })).ready).toBe(false);
  });
  it("M4 malformed entries never produce ready=true (a throw counts as refusal)", () => {
    for (const bad of [null, {}, { citizenId: "x" }, { ...base()[0]!, credential: undefined }, { ...base()[0]!, family: "gemini" }, "text"]) {
      let ready: boolean | "threw" = "threw";
      try { ready = validateProviderReadinessPreflight(good({ assignments: [bad as never, base()[1]!] })).ready; } catch { ready = "threw"; }
      expect(ready === "threw" || ready === false).toBe(true);
    }
  });
  it("M5 [RED] numeric limits are not validated: a negative timeout, 99 retries and a zero token limit are reported READY (the strict assignment schema exists but preflight does not use it)", () => {
    const r = validateProviderReadinessPreflight(good({ assignments: base({ timeoutMs: -1, maxRetries: 99, maxInputTokens: 0 }) }));
    expect(r.ready).toBe(false);
  });
  it("M6 --config pointing at a missing or corrupt file exits 2 without a stack that contains the file contents", async () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, '{"env": {"KEY_GPT_A": "sk-proj-QA-SENTINEL-SECRET-BAD"');
    const r = await cli(["--config", bad]);
    expect(r.code).toBe(2);
    expect(r.out + r.err).not.toContain("QA-SENTINEL-SECRET");
    expect(existsSync(bad)).toBe(true);
  }, 60_000);
});

describe("inherited defect: the preflight is advisory; the code that actually sends does not enforce what it checks", () => {
  it("I1 [RED] preflight rejects a ChatGPT JWT for a GPT citizen, yet CitizenProviderRegistry (D1 from PR #107) still accepts it and would send it", async () => {
    const { CitizenProviderRegistry, PaidRequestGate } = await import("../../../packages/cognition/src/routing/index.js");
    const jwt = "eyJhbGciOiJSUzI1NiJ9.QA-SENTINEL-SECRET.sig";
    expect(validateProviderReadinessPreflight(good({ env: { ...good().env, KEY_GPT_A: jwt } })).ready).toBe(false);
    let sent = 0;
    let refused = false;
    try {
      const gate = PaidRequestGate.fromApproval({ ownerApprovalReference: "QA", runId: "r", maxRequests: 5, expiresAt: new Date(Date.now() + 1e6).toISOString() }, { env: { [PAID_RUN_APPROVAL_ENV]: "r" } });
      const registry = new CitizenProviderRegistry({
        runId: "r", assignments: [base()[0]!], experiment: { maxConcurrency: 1, maxRequestsPerRun: 5, spendAllowanceUsd: 1 }, resolveSecret: () => jwt, allowPaidRequests: true, gate,
        fetchImpl: (async () => { sent += 1; return new Response("{}", { status: 500 }); }) as never,
      });
      await registry.providerFor("gpt-a").decide({ citizenName: "GPT_A", health: 20, hunger: 18, occupation: "settler", inventory: [], settlementNeeds: [], memories: [], nearbyCitizens: [], gameFacts: [] } as never).catch(() => undefined);
    } catch { refused = true; }
    expect(refused || sent === 0).toBe(true);
  });
});
