import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCognition, PAID_RUN_APPROVAL_ENV } from "@civ/cognition";
import { loadConfig } from "@civ/shared";
import { assertUsableKey, paidGateForSimStart, paidRefusalNotice } from "./paid-gate.js";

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

describe("the key check of sim:start", () => {
  const [start, end] = ["sk-fakefakefake", "restofthefakekey"];
  const withKey = (key: string, over: Record<string, string> = {}) =>
    loadConfig({
      LLM_ENABLED: "true",
      LLM_PROVIDER: "openai",
      CLOUD_LLM_ENABLED: "true",
      OPENAI_API_KEY: key,
      ...over,
    });

  it.each([
    [`${start}\n${end}`, "has a space, line break or other character"],
    [`${start}\u200b${end}`, "has a space, line break or other character"],
    [`${start}${end}\r\n`, "has a space or line break before or after"],
    [` ${start}${end}`, "has a space or line break before or after"],
    ["  ", "is not set"],
  ])("refuses %j, naming only the variable", (key, why) => {
    let message = "";
    try {
      assertUsableKey(withKey(key));
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(`credential OPENAI_API_KEY ${why}`);
    expect(message).not.toMatch(/fakefake|restofthe/);
  });

  it("accepts a key without them, and ignores a key that will not be used", () => {
    expect(() => assertUsableKey(withKey(start + end))).not.toThrow();
    const broken = `${start}\n${end}`;
    for (const [name, value] of [
      ["LLM_ENABLED", "false"],
      ["LLM_PROVIDER", "ollama"],
      ["CLOUD_LLM_ENABLED", "false"],
    ] as const)
      expect(() => assertUsableKey(withKey(broken, { [name]: value }))).not.toThrow();
  });

  it("stops the launcher before it looks for a server, printing no part of the key", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./index.ts", import.meta.url))],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          LLM_ENABLED: "true",
          LLM_PROVIDER: "openai",
          CLOUD_LLM_ENABLED: "true",
          OPENAI_API_KEY: `${start}\n${end}`,
          // Should the check ever be missing, nothing answers here and nothing is started.
          AUTO_START_PAPER: "false",
          MINECRAFT_HOST: "127.0.0.1",
          MINECRAFT_PORT: "1",
          DATABASE_PATH: ":memory:",
        },
      },
    );
    const printed = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(printed).toContain("credential OPENAI_API_KEY has a space, line break");
    expect(printed).not.toMatch(/fakefake|restofthe|Paper is not reachable/);
  }, 90_000);
});
