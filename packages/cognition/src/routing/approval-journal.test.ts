import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createJsonFileCitizenSessionStore } from "./citizen-registry.js";
import { PaidRequestGate, PAID_RUN_APPROVAL_ENV } from "./paid-request-gate.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const approval = {
  runId: "approval-race",
  ownerApprovalReference: "offline-journal-test",
  maxRequests: 3,
  expiresAt: "2099-01-01T00:00:00.000Z",
};
const gate = (file: string) =>
  PaidRequestGate.fromApproval(approval, {
    env: { [PAID_RUN_APPROVAL_ENV]: approval.runId },
    store: createJsonFileCitizenSessionStore(file),
  });
function file() {
  const dir = mkdtempSync(join(tmpdir(), "approval-journal-"));
  dirs.push(dir);
  return join(dir, "session.json");
}
describe("durable approval authorization boundary", () => {
  it.each(["accounting", "authorization"])("missing %s state does not reset the grant", (which) => {
    const path = file();
    const original = gate(path);
    expect(original.take()).toBeUndefined();
    unlinkSync(which === "accounting" ? path : `${path}.approvals.json`);
    expect(gate(path).take()).toBeDefined();
    expect(original.take()).toBeDefined();
  });
  it("two OS workers cannot over-grant one approval", async () => {
    const path = file();
    const storeModule = new URL("./citizen-registry.ts", import.meta.url).href;
    const gateModule = new URL("./paid-request-gate.ts", import.meta.url).href;
    const workers = Array.from({ length: 2 }, () => {
      const code = `const {createJsonFileCitizenSessionStore}=await import(${JSON.stringify(storeModule)});const {PaidRequestGate,PAID_RUN_APPROVAL_ENV}=await import(${JSON.stringify(gateModule)});const ap=${JSON.stringify(approval)};const gate=PaidRequestGate.fromApproval(ap,{env:{[PAID_RUN_APPROVAL_ENV]:ap.runId},store:createJsonFileCitizenSessionStore(${JSON.stringify(path)})});console.log('ready');process.stdin.once('data',()=>{let granted=0;for(let i=0;i<10;i++)if(gate.take()===undefined)granted++;console.log(JSON.stringify({granted}));process.exit(0);});`;
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", code],
        { stdio: ["pipe", "pipe", "pipe"], timeout: 15000 },
      );
      let stdout = "",
        stderr = "";
      let ready!: () => void;
      const prepared = new Promise<void>((r) => (ready = r));
      const finished = new Promise<number>((resolve, reject) => {
        child.stdout.on("data", (c) => {
          stdout += c;
          if (stdout.includes("ready\n")) ready();
        });
        child.stderr.on("data", (c) => (stderr += c));
        child.on("error", reject);
        child.on("close", (status) => {
          if (status !== 0) {
            reject(new Error(stderr));
            return;
          }
          try {
            resolve((JSON.parse(stdout.trim().split("\n").at(-1)!) as { granted: number }).granted);
          } catch (e) {
            reject(e);
          }
        });
      });
      return { child, prepared, finished };
    });
    try {
      await Promise.all(workers.map((w) => w.prepared));
      for (const w of workers) w.child.stdin.write("start\n");
      const counts = await Promise.all(workers.map((w) => w.finished));
      expect(counts.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
      expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(approval.maxRequests);
    } finally {
      for (const w of workers) if (w.child.exitCode === null) w.child.kill("SIGKILL");
    }
  }, 20000);
});
