/** The single configured cloud provider sends nothing without the run's approval. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PAID_RUN_APPROVAL_ENV,
  PaidRequestGate,
  type OpenAiResponsesProvider,
} from "@civ/cognition";
import { loadConfig } from "@civ/shared";
import { AgentManager } from "./manager.js";
import { CivilizationStore } from "./store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

const prompt = {
  citizenName: "Atlas",
  inventory: [],
  settlementNeeds: [],
  memories: [],
  nearbyCitizens: [],
};

const REPLY = {
  id: "resp-1",
  status: "completed",
  output: [],
  usage: { input_tokens: 1_000, output_tokens: 100 },
};

function setup(extra: Record<string, string> = {}, maxRequests = 1) {
  const dir = mkdtempSync(join(tmpdir(), "civ-paid-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const network = vi.fn(async () => new Response("{}", { status: 400 }));
  vi.stubGlobal("fetch", network);
  const file = join(dir, "civ.sqlite");
  const config = loadConfig({
    DATABASE_PATH: file,
    LLM_ENABLED: "true",
    LLM_PROVIDER: "openai",
    CLOUD_LLM_ENABLED: "true",
    OPENAI_API_KEY: "synthetic",
    SIM_CITIZEN_COUNT: "0",
    ...extra,
  });
  const approved = () =>
    PaidRequestGate.fromApproval(
      {
        ownerApprovalReference: "test",
        runId: "run-7",
        maxRequests,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { env: { [PAID_RUN_APPROVAL_ENV]: "run-7" } },
    );
  const ask = async (paidGate?: PaidRequestGate) => {
    const manager = new AgentManager(config, undefined, { paidGate });
    await manager["cognition"].decide(prompt).catch(() => undefined);
    const budget = (manager["cognition"] as OpenAiResponsesProvider).budgetSnapshot;
    await manager.stop();
    return budget;
  };
  /** Runs SQL on the database between two launches. */
  const edit = (sql: string) => {
    const store = new CivilizationStore(file);
    store.db.exec(sql);
    store.close();
  };
  return { config, network, approved, ask, edit };
}

describe("paid requests from the configured cloud provider", () => {
  it("sends nothing without an approval", async () => {
    const t = setup();
    await t.ask();
    await t.ask(PaidRequestGate.denyAll());
    expect(t.network).not.toHaveBeenCalled();
  });

  it("sends an approved request, and a relaunch does not start the count again", async () => {
    const t = setup();
    await t.ask(t.approved());
    await t.ask(t.approved());
    expect(t.network).toHaveBeenCalledTimes(1);
  });

  it("continues the spending of an earlier launch", async () => {
    const t = setup({}, 5);
    t.network.mockImplementation(async () => Response.json(REPLY));
    const first = await t.ask(t.approved());
    expect(first.spendUsd).toBeGreaterThan(0);
    const second = await t.ask(t.approved());
    expect(t.network).toHaveBeenCalledTimes(2);
    expect(second.spendUsd).toBeCloseTo(first.spendUsd * 2, 10);
  });

  it("keeps a request that never settled as held, as after a crash", async () => {
    const t = setup({ CLOUD_MAX_RETRIES: "0" }, 5);
    let saved: { heldUsd: number } | undefined;
    let manager: AgentManager | undefined;
    t.network.mockImplementation(async () => {
      saved = JSON.parse(manager!.store.getMeta("paid_spend:run-7")!) as { heldUsd: number };
      return Response.json(REPLY);
    });
    manager = new AgentManager(t.config, undefined, { paidGate: t.approved() });
    await manager["cognition"].decide(prompt).catch(() => undefined);
    await manager.stop();
    expect(saved!.heldUsd).toBeGreaterThan(0);
    t.edit(`UPDATE sim_meta SET value = '${JSON.stringify(saved)}' WHERE key = 'paid_spend:run-7'`);
    manager = new AgentManager(t.config, undefined, { paidGate: t.approved() });
    const restored = (manager["cognition"] as OpenAiResponsesProvider).budgetSnapshot;
    await manager.stop();
    expect(restored.heldUsd).toBeCloseTo(saved!.heldUsd, 10);
  });

  it("stays closed after a launch that stopped spending because a cost was unknown", async () => {
    const t = setup({}, 5);
    t.network.mockImplementation(async () => Response.json({ ...REPLY, usage: undefined }));
    await t.ask(t.approved());
    await t.ask(t.approved());
    expect(t.network).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an unreadable count", "UPDATE sim_meta SET value = 'x' WHERE key = 'paid_requests:run-7'"],
    ["no spending record", "DELETE FROM sim_meta WHERE key = 'paid_spend:run-7'"],
    ["a damaged one", "UPDATE sim_meta SET value = '{}' WHERE key = 'paid_spend:run-7'"],
  ])("sends nothing on a relaunch with %s", async (_name, sql) => {
    const t = setup({}, 5);
    await t.ask(t.approved());
    t.edit(sql);
    await t.ask(t.approved());
    expect(t.network).toHaveBeenCalledTimes(1);
  });
});
