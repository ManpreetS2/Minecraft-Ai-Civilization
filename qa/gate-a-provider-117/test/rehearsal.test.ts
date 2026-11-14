import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Independent audit of Gemini's two-citizen rehearsal, PR #117 (33e43b196a299d9b55c701868b6626e419fe5664). OFFLINE. The runner is executed as the
 * repository's own CLI under a preload that records and blocks every network attempt, writing its receipts to a tmp path (never the tracked file).
 * [RED] = fails on purpose (ordinary assertion).
 */
const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "../../.."));
const GUARD = join(dirname(fileURLToPath(import.meta.url)), "net-guard.cjs");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
type Receipt = { rehearsalId: string; disclaimer: string; status: string; timestamp: string; phases: Array<{ phase: number; id: string; name: string; status: string; details: string; receipts: Record<string, unknown> }>; summary: Record<string, unknown> } & Record<string, unknown>;

let cached: Promise<{ code: number | null; net: string[]; receipt: Receipt; printed: string }> | undefined;

function runRehearsal() {
  cached ??= (async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rh117-")));
    dirs.push(dir);
    const log = join(dir, "net.log"); writeFileSync(log, "");
    const out = join(dir, "receipts.json");
    const res = await new Promise<{ code: number | null; printed: string }>((resolve) => {
      const guard = GUARD.replace(/\\/g, "/");
      const c =
        process.platform === "win32"
          ? spawn("cmd.exe", ["/c", join(ROOT, "node_modules", ".bin", "tsx.cmd"), "scripts/provider-rehearsal.ts", "--out", out], {
              cwd: ROOT,
              env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_OPTIONS: `--require ${guard}`, NET_GUARD_LOG: log },
            })
          : spawn(join(ROOT, "node_modules/.bin/tsx"), ["scripts/provider-rehearsal.ts", "--out", out], {
              cwd: ROOT,
              env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_OPTIONS: `--require ${GUARD}`, NET_GUARD_LOG: log },
            });
      let printed = "";
      c.stdout.on("data", (d: Buffer) => { printed += String(d); });
      c.stderr.on("data", (d: Buffer) => { printed += String(d); });
      c.on("close", (code) => resolve({ code, printed }));
    });
    return { code: res.code, printed: res.printed, net: readFileSync(log, "utf8").split("\n").filter(Boolean), receipt: JSON.parse(readFileSync(out, "utf8")) as Receipt };
  })();
  return cached;
}

describe("what the rehearsal does", () => {
  it("H1 CONTROL: it runs through the repository CLI with zero network attempts, exits 0, and reports 9 PASS phases", async () => {
    const r = await runRehearsal();
    expect(r.code).toBe(0);
    expect(r.net).toEqual([]);
    expect(r.receipt.status).toBe("PASS");
    expect(r.receipt.phases).toHaveLength(9);
    expect(r.receipt.phases.every((p) => p.status === "PASS")).toBe(true);
  }, 240_000);

  it("H2 CONTROL: it drives the real manager, registry and JSON persistence (source facts), not a reimplementation", () => {
    const src = readFileSync(join(ROOT, "experiments/gate-a-provider-readiness/src/rehearsal-runner.ts"), "utf8");
    expect(src).toMatch(/GateAOfflineHarness/);
    expect(src).toMatch(/createJsonFileCitizenSessionStore/);
    const harness = readFileSync(join(ROOT, "experiments/gate-a-provider-readiness/src/provider-harness.ts"), "utf8");
    expect(harness).toMatch(/new AgentManager\(/);
    expect(harness).toMatch(/new CitizenProviderRegistry\(/);
  });

  it("H3 CONTROL: the two citizens' isolation receipts are not self-referential: a fresh harness run here reproduces them", async () => {
    const { GateAOfflineHarness } = await import("../../../experiments/gate-a-provider-readiness/src/provider-harness.js");
    const { openaiWire, claudeWire } = await import("../../../experiments/gate-a-provider-readiness/src/rehearsal-runner.js");
    const h = new GateAOfflineHarness();
    await h.init();
    h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
    h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
    h.store.appendEvent({ id: "ev-g", citizenId: "gpt-a", type: "TaskCompleted", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "H3-GPT-ONLY", visibility: { class: "actor_private" } } } as never);
    h.store.addMemory({ id: "m-g", citizenId: "gpt-a", kind: "episodic", content: "H3-GPT-ONLY", importance: 0.99, createdAt: "2026-01-01T00:00:00.000Z" }, { sourceEventId: "ev-g" });
    await h.tickBoth();
    expect(JSON.stringify(h.openaiTransport.calls.map((c) => c.body))).toContain("H3-GPT-ONLY");
    expect(JSON.stringify(h.claudeTransport.calls.map((c) => c.body))).not.toContain("H3-GPT-ONLY");
    await h.stop();
  }, 60_000);
});

describe("receipts: simulated versus real, source identity, promotion", () => {
  it("S1 [RED] the receipt carries a sourceSha that identifies the tested source", async () => {
    const r = await runRehearsal();
    const flat = JSON.stringify(r.receipt);
    expect(r.receipt).toHaveProperty("sourceSha");
    expect(flat).toMatch(/"sourceSha"\s*:\s*"[0-9a-f]{40}"/);
  }, 240_000);

  it("S2 [RED] the receipt has a machine-readable marker that it is simulated (a prose disclaimer is not a field a consumer can test)", async () => {
    const r = await runRehearsal();
    const topLevelKeys = Object.keys(r.receipt).join(" ");
    expect(topLevelKeys).toMatch(/simulat|environment|mode|transport/i);
  }, 240_000);

  it("S3 [RED] a phase receipt that names the REAL OpenAI/Anthropic endpoints and key prefixes also says its transport was simulated", async () => {
    const r = await runRehearsal();
    const p3 = r.receipt.phases.find((p) => p.id === "REHEARSAL-03")!;
    expect(JSON.stringify(p3.receipts)).toContain("https://api.openai.com/v1/responses"); // precondition: it looks like a live receipt
    expect(JSON.stringify(p3)).toMatch(/simulat|mock|synthetic|fake/i);
  }, 240_000);

  it("S4 CONTROL: the receipt cannot be mistaken for Minecraft evidence: no Paper, port, session or physical field anywhere", async () => {
    const r = await runRehearsal();
    expect(JSON.stringify(r.receipt)).not.toMatch(/"(paper|port|world|serverBinding|authenticatedPaper|physical|evidenceClass)"/i);
  }, 240_000);

  it("S5 CONTROL: the disclaimer states offline/simulated and that it is not real Paper or live inference", async () => {
    const r = await runRehearsal();
    expect(r.receipt.disclaimer).toMatch(/OFFLINE SIMULATED/);
    expect(r.receipt.disclaimer).toMatch(/NOT represent real Paper/i);
  }, 240_000);

  it("S6 [RED] the readiness report on disk names a sourceSha that is not the code that produced it (hard-coded literal, inherited from PR #98)", () => {
    const report = JSON.parse(readFileSync(join(ROOT, "experiments/gate-a-provider-readiness/reports/gate-a-readiness-report.json"), "utf8")) as { sourceSha: string };
    const runner = readFileSync(join(ROOT, "experiments/gate-a-provider-readiness/src/runner.ts"), "utf8");
    expect(runner).not.toMatch(/SOURCE_SHA\s*=\s*"[0-9a-f]{40}"/);
    expect(report.sourceSha).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("crashes and aborted requests", () => {
  it("K1 the rehearsal itself has no crash-with-request-in-flight phase; accounting truthfulness there is only shown by the separate PR #108 tests (rerun below)", async () => {
    const r = await runRehearsal();
    expect(r.receipt.phases.map((p) => p.name).join(" ")).not.toMatch(/crash|kill|abort_restart/i);
  }, 240_000);
});
