import { describe, expect, it } from "vitest";
import { loadConfig } from "@civ/shared";
import { paidGateFor, paidRefusalNotice } from "./paid-gate.js";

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
});
