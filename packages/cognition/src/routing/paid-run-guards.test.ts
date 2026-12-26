import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CognitionPrompt } from "../schema.js";
import {
  CitizenProviderRegistry,
  createJsonFileCitizenSessionStore,
  type CitizenAssignment,
  type CitizenRegistryOptions,
  type CitizenSessionStore,
} from "./citizen-registry.js";
import { liveClaudeTransportFactory } from "./claude-sdk-transport.js";
import { OFFLINE_2V2_ASSIGNMENTS, createScriptedClaudeTransport } from "./offline-fixture.js";
import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "./paid-request-gate.js";

/**
 * The session files are real, but the wait for the disk is only counted: each save waits twice, and on a busy Windows
 * machine these tests spent seconds on it.
 */
const flushes = vi.hoisted(() => ({ content: 0, name: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (path: string, data: string, options?: { flush?: boolean }) => {
      if (options?.flush) flushes.content += 1;
      fs.writeFileSync(path, data, { ...options, flush: false });
    },
    fsyncSync: () => void (flushes.name += 1),
  };
});

/** Offline only: injected fetches, synthetic keys and approvals. The platform fetch is a tripwire. */
const RUN = "paid-run";
const DECISION = JSON.stringify({
  goal: "gather_food",
  priority: 0.5,
  reason: "hungry",
  targetCitizenId: null,
  communication: null,
});
const gptA = OFFLINE_2V2_ASSIGNMENTS[0]!;
const claudeA = OFFLINE_2V2_ASSIGNMENTS[2]!;
const prompt = (assignment: CitizenAssignment): CognitionPrompt => ({
  citizenName: assignment.citizenName,
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
});

const networkGuard = vi.fn(async () => {
  throw new Error("REAL NETWORK ATTEMPT");
});
const dirs: string[] = [];
beforeEach(() => {
  networkGuard.mockClear();
  vi.stubGlobal("fetch", networkGuard);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(networkGuard).not.toHaveBeenCalled();
});

function fileStore(): CitizenSessionStore {
  const dir = mkdtempSync(join(tmpdir(), "paid-run-"));
  dirs.push(dir);
  return createJsonFileCitizenSessionStore(join(dir, "sessions.json"));
}

const gate = (maxRequests = 100, runId = RUN) =>
  PaidRequestGate.fromApproval(
    {
      ownerApprovalReference: "synthetic-owner-approval",
      runId,
      maxRequests,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { env: { [PAID_RUN_APPROVAL_ENV]: runId } },
  );

function network(onSend: () => void = () => undefined, status = 200) {
  const sent: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    sent.push(url);
    onSend();
    if (status !== 200) return new Response("{}", { status });
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    const usage = { input_tokens: 100, output_tokens: 20 };
    const body = url.includes("openai")
      ? { id: "resp_1", output_text: DECISION, usage }
      : {
          id: "msg_1",
          model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: DECISION }],
          usage,
        };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

function registry(
  net: ReturnType<typeof network>,
  paidGate: PaidRequestGate,
  over: Partial<CitizenRegistryOptions> = {},
) {
  return new CitizenProviderRegistry({
    runId: RUN,
    assignments: [gptA, claudeA],
    experiment: { maxConcurrency: 4, maxRequestsPerRun: 50, spendAllowanceUsd: 1 },
    resolveSecret: (ref) => `sk-ant-api03-synthetic-${ref.env}`,
    allowPaidRequests: true,
    retryBaseDelayMs: 0,
    fetchImpl: net.fetchImpl,
    paidRequestGate: paidGate,
    claudeTransportFor: liveClaudeTransportFactory(paidGate, net.fetchImpl),
    store: fileStore(),
    ...over,
  });
}
const decide = (reg: CitizenProviderRegistry, a: CitizenAssignment) =>
  reg.providerFor(a.citizenId).decide(prompt(a));

describe("GPT citizens need the same approval", () => {
  it("does not start with paid requests on and no gate", () => {
    const net = network();
    expect(() =>
      registry(net, gate(), { assignments: [gptA], paidRequestGate: undefined }),
    ).toThrow(/PaidRequestGate/);
    expect(net.sent).toEqual([]);
  });

  it("sends nothing without approval, holds no spend and does not fall back", async () => {
    const net = network();
    const reg = registry(net, PaidRequestGate.denyAll(), { assignments: [gptA] });
    await expect(decide(reg, gptA)).rejects.toThrow(/OpenAI request not sent: .*not approved/);
    expect(net.sent).toEqual([]);
    expect(reg.accounting().experiment).toMatchObject({ spendUsd: 0, heldUsd: 0, closed: false });
  });

  it("counts both families against one ceiling, retries included", async () => {
    const net = network(undefined, 503);
    const paidGate = gate(2);
    const reg = registry(net, paidGate, { assignments: [{ ...gptA, maxRetries: 2 }, claudeA] });
    await expect(decide(reg, gptA)).rejects.toThrow(/ceiling/);
    await expect(decide(reg, claudeA)).rejects.toThrow(/ceiling/);
    expect(net.sent).toHaveLength(2);
    expect(paidGate.snapshot.requestsTaken).toBe(2);
  });
});

describe("the approval must name this run", () => {
  it.each([
    ["GPT", gptA],
    ["Claude", claudeA],
  ])("refuses to start a %s citizen under another run's approval", (_family, assignment) => {
    const net = network();
    expect(() => registry(net, gate(100, "another-run"), { assignments: [assignment] })).toThrow(
      /approval is for run another-run/,
    );
    expect(net.sent).toEqual([]);
  });
});

describe("one gate counts the whole registry", () => {
  it("refuses a paid transport that shows no gate", () => {
    const net = network();
    expect(() =>
      registry(net, gate(), {
        assignments: [claudeA],
        claudeTransportFor: () => ({
          ...createScriptedClaudeTransport(() => ({})),
          paid: true,
        }),
      }),
    ).toThrow(/PaidRequestGate/);
  });

  it("refuses a transport that uses a different gate", () => {
    const net = network();
    expect(() =>
      registry(net, gate(), { claudeTransportFor: liveClaudeTransportFactory(gate()) }),
    ).toThrow(/same PaidRequestGate/);
  });
});

describe("a paid run needs a session store", () => {
  it.each([
    ["GPT", gptA],
    ["Claude", claudeA],
  ])("refuses to start a paid %s citizen without one", (_family, assignment) => {
    const net = network();
    expect(() => registry(net, gate(), { assignments: [assignment], store: undefined })).toThrow(
      /session store/,
    );
    expect(net.sent).toEqual([]);
  });
});

describe("a relaunch continues the approved count", () => {
  it("does not start again from zero", async () => {
    const net = network();
    const store = fileStore();
    const first = registry(net, gate(2), { store });
    await decide(first, gptA);
    await decide(first, claudeA);

    const relaunchedGate = gate(2);
    const relaunched = registry(net, relaunchedGate, { store });
    await expect(decide(relaunched, claudeA)).rejects.toThrow(/ceiling/);
    await expect(decide(relaunched, gptA)).rejects.toThrow(/ceiling/);
    expect(relaunchedGate.snapshot.requestsTaken).toBe(2);
    expect(net.sent).toHaveLength(2);
  });

  it("flushes every save to the disk, the content and then the new name", () => {
    const store = fileStore();
    const before = { ...flushes };
    registry(network(), gate(), { store });
    const { sessionId } = store.load(claudeA.citizenId)!;
    expect(sessionId).toBeTruthy();
    const saves = flushes.content - before.content;
    expect(saves).toBeGreaterThan(0);
    expect(flushes.name - before.name).toBe(saves);
  });

  it("saves the count before the request leaves", async () => {
    const store = fileStore();
    const seen: Array<number | undefined> = [];
    const net = network(() => seen.push(store.load(gptA.citizenId)?.paidRequestsTaken));
    const reg = registry(net, gate(), { store });
    await decide(reg, claudeA);
    await decide(reg, gptA);
    expect(seen).toEqual([1, 2]);
  });

  it("sends nothing when the count cannot be saved", async () => {
    const net = network();
    const real = fileStore();
    let failing = false;
    const store: CitizenSessionStore = {
      load: real.load,
      save: (record) => {
        if (failing && record.paidRequestsTaken) throw new Error("disk full");
        real.save(record);
      },
    };
    const reg = registry(net, gate(), { store });
    failing = true;
    await expect(decide(reg, claudeA)).rejects.toThrow(/could not be saved/);
    expect(net.sent).toEqual([]);
  });

  it("keeps the count through an offline launch in between", async () => {
    const net = network();
    const store = fileStore();
    await decide(registry(net, gate(1), { store }), claudeA);
    registry(net, gate(1), {
      store,
      allowPaidRequests: false,
      claudeTransportFor: () => createScriptedClaudeTransport(() => ({})),
    });
    await expect(decide(registry(net, gate(1), { store }), claudeA)).rejects.toThrow(/ceiling/);
    expect(net.sent).toHaveLength(1);
  });

  it("refuses a stored count that is not a whole number", async () => {
    const net = network();
    const store = fileStore();
    await decide(registry(net, gate(), { store }), claudeA);
    store.save({ ...store.load(claudeA.citizenId)!, paidRequestsTaken: -5 });
    expect(() => registry(net, gate(), { store })).toThrow(/malformed/);
  });
});
