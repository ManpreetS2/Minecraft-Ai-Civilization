import { afterEach, describe, expect, it, vi } from "vitest";
import { createCognition, PAID_RUN_APPROVAL_ENV } from "@civ/cognition";
import { loadConfig } from "@civ/shared";
import { paidGateForSimStart, paidRefusalNotice } from "./paid-gate.js";

const cloud = () =>
  loadConfig({
    LLM_ENABLED: "true",
    LLM_PROVIDER: "openai",
    CLOUD_LLM_ENABLED: "true",
    OPENAI_API_KEY: "synthetic",
    SIM_RUN_ID: "run-7",
    CLOUD_MAX_REQUESTS_PER_RUN: "2",
  });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("paid requests from sim:start", () => {
  it.each([undefined, "run-6", "run-7"])("refuses with console approval %s", (approval) => {
    vi.stubEnv(PAID_RUN_APPROVAL_ENV, approval);
    const gate = paidGateForSimStart();
    expect(gate.take()).toMatch(/not approved/);
    expect(gate.snapshot).toMatchObject({ approved: false, requestsTaken: 0, maxRequests: 0 });
    expect(paidRefusalNotice(cloud())).toMatch(/separately approved demo launcher/);
  });

  it("cannot use a matching demo approval to send a request, including after relaunch", async () => {
    vi.stubEnv(PAID_RUN_APPROVAL_ENV, "run-7");
    const network = vi.fn(async () => new Response("{}", { status: 400 }));
    for (let launch = 0; launch < 2; launch += 1) {
      const gate = paidGateForSimStart();
      const cognition = createCognition(cloud(), {
        paidGate: gate,
        fetchImpl: network,
      });
      await cognition
        .decide({
          citizenName: "Atlas",
          inventory: [],
          settlementNeeds: [],
          memories: [],
          nearbyCitizens: [],
        })
        .catch(() => undefined);
      expect(gate.snapshot.denied).toBeGreaterThan(0);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it("does not warn for local or disabled cognition", () => {
    expect(paidRefusalNotice(loadConfig({ LLM_ENABLED: "false" }))).toBeUndefined();
    expect(
      paidRefusalNotice(loadConfig({ LLM_ENABLED: "true", LLM_PROVIDER: "ollama" })),
    ).toBeUndefined();
  });
});
