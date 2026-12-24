import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireRunLock } from "@civ/agent-core";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@civ/shared";
import { holdPaidRun, paidGateFor, paidRefusalNotice } from "./paid-gate.js";

const cloud = (extra: Record<string, string> = {}) =>
  loadConfig({
    LLM_ENABLED: "true",
    LLM_PROVIDER: "openai",
    CLOUD_LLM_ENABLED: "true",
    OPENAI_API_KEY: "synthetic",
    ...extra,
  });

describe("paid approval for sim:start", () => {
  it.each<[string, Record<string, string>, string | undefined]>([
    ["no run id", {}, "run-7"],
    ["nothing typed", { SIM_RUN_ID: "run-7" }, undefined],
    ["another run typed", { SIM_RUN_ID: "run-7" }, "run-6"],
  ])("refuses with %s, and says so", (_name, extra, approval) => {
    const config = cloud(extra);
    const gate = paidGateFor(config, approval);
    expect(gate.take()).toBeDefined();
    expect(paidRefusalNotice(config, gate)).toMatch(/no cloud request will be sent/);
  });

  it("allows the named run, up to the configured request ceiling", () => {
    const config = cloud({ SIM_RUN_ID: "run-7", CLOUD_MAX_REQUESTS_PER_RUN: "2" });
    const gate = paidGateFor(config, "run-7");
    expect(paidRefusalNotice(config, gate)).toBeUndefined();
    expect([gate.take(), gate.take()]).toEqual([undefined, undefined]);
    expect(gate.take()).toMatch(/used up/);
  });

  it("says nothing when no cloud provider is configured", () => {
    const config = loadConfig({});
    expect(paidRefusalNotice(config, paidGateFor(config, undefined))).toBeUndefined();
  });

  it("refuses a second process on the approved run id, and leaves other runs alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-paid-"));
    const gate = (id: string, typed?: string) => paidGateFor(cloud({ SIM_RUN_ID: id }), typed);
    const held = [acquireRunLock(join(dir, "paid-run-run-7.lock"))];
    try {
      expect(() => holdPaidRun(gate("run-7", "run-7"), dir)).toThrow(/already running/);
      expect(holdPaidRun(gate("run-7"), dir)).toBeUndefined();
      held.push(holdPaidRun(gate("run/8", "run/8"), dir));
      expect(() => holdPaidRun(gate("run/8", "run/8"), dir)).toThrow(/already running/);
    } finally {
      for (const release of held) release?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continues the count after a restart, whatever database is used", () => {
    const dir = mkdtempSync(join(tmpdir(), "civ-paid-"));
    const config = cloud({ SIM_RUN_ID: "run-7", CLOUD_MAX_REQUESTS_PER_RUN: "2" });
    const launch = () => {
      const gate = paidGateFor(config, "run-7");
      return { gate, release: holdPaidRun(gate, dir) };
    };
    try {
      const first = launch();
      expect(first.gate.take()).toBeUndefined();
      first.release?.();
      const second = launch();
      expect(second.gate.take()).toBeUndefined();
      expect(second.gate.take()).toMatch(/used up/);
      second.release?.();
      const third = launch();
      third.release?.();
      expect(paidRefusalNotice(config, third.gate)).toMatch(/used up/);

      writeFileSync(join(dir, "paid-run-run-7.count"), "");
      const damaged = launch();
      damaged.release?.();
      expect(damaged.gate.take()).toMatch(/unreadable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
