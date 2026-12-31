/** The single configured cloud provider sends nothing without the run's approval. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "@civ/cognition";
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "civ-paid-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const network = vi.fn(async () => new Response("{}", { status: 400 }));
  vi.stubGlobal("fetch", network);
  const config = loadConfig({
    DATABASE_PATH: join(dir, "civ.sqlite"),
    LLM_ENABLED: "true",
    LLM_PROVIDER: "openai",
    CLOUD_LLM_ENABLED: "true",
    OPENAI_API_KEY: "synthetic",
    SIM_CITIZEN_COUNT: "0",
  });
  const approved = () =>
    PaidRequestGate.fromApproval(
      {
        ownerApprovalReference: "test",
        runId: "run-7",
        maxRequests: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { env: { [PAID_RUN_APPROVAL_ENV]: "run-7" } },
    );
  const ask = async (paidGate?: PaidRequestGate) => {
    const manager = new AgentManager(config, undefined, { paidGate });
    await manager["cognition"].decide(prompt).catch(() => undefined);
    await manager.stop();
  };
  const save = (count: string) => {
    const store = new CivilizationStore(config.DATABASE_PATH);
    store.setMeta("paid_requests:run-7", count);
    store.close();
  };
  return { network, approved, ask, save };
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

  it.each(["", "  ", "x", "-1", "1.5", "1"])(
    "sends nothing with %j as the saved count",
    async (count) => {
      const t = setup();
      t.save(count);
      await t.ask(t.approved());
      expect(t.network).not.toHaveBeenCalled();
    },
  );
});
