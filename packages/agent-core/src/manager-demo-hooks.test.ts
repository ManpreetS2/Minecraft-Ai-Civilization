import { describe, expect, it, vi } from "vitest";
import type { MinecraftBody, MinecraftBodyOptions } from "@civ/minecraft-adapter";
import { fail, loadConfig, ok } from "@civ/shared";
import { AgentManager } from "./manager.js";
import { CivilizationStore } from "./store.js";
import { persistCitizenLastOutcome } from "./task-recovery.js";

const ROSTER = [
  { id: "c1", name: "Ada" },
  { id: "c2", name: "Bo_2" },
];

function manager(options: { failing?: string; requireAllSpawned?: boolean } = {}) {
  const store = new CivilizationStore(":memory:");
  const config = loadConfig({ LLM_ENABLED: "false", SIM_TICK_MS: "600000" });
  const usernames: string[] = [];
  const bodyFactory = ({ username }: MinecraftBodyOptions) => {
    usernames.push(username);
    const body = {
      connected: false,
      isDeceased: () => false,
      connect: async () => {
        if (username === options.failing) return fail("TIMEOUT", "no spawn", 0, true);
        body.connected = true;
        return ok({ username }, 0);
      },
      observe: () => ({
        username,
        connected: true,
        spawned: false,
        inventory: [],
        players: [],
        nearby: [],
      }),
      inventory: () => [],
      reconnectAttempts: () => 0,
      disconnect: async () => undefined,
    };
    return body as unknown as MinecraftBody;
  };
  const agents = new AgentManager(config, store, {
    bodyFactory,
    roster: ROSTER,
    requireAllSpawned: options.requireAllSpawned,
  });
  return { agents, store, usernames };
}

describe("demo hooks on AgentManager", () => {
  it("starts the given roster and restores each citizen's last outcome", async () => {
    const { agents, store, usernames } = manager();
    const outcome = {
      task: "gather_wood",
      action: "mineBlock",
      success: false,
      streak: 2,
      code: "PATH_BLOCKED",
    };
    persistCitizenLastOutcome(store, "c2", outcome);
    await agents.start(2);
    expect(usernames).toEqual(["Ada", "Bo_2"]);
    expect(agents.get("Bo_2")?.lastOutcome).toEqual(outcome);
    expect(agents.get("Ada")?.lastOutcome).toBeUndefined();
    await agents.stop();
  }, 10_000);

  it("refuses to begin ticking when a required citizen does not spawn", async () => {
    const { agents } = manager({ failing: "Bo_2", requireAllSpawned: true });
    const tick = vi.spyOn(agents as unknown as { tick(): Promise<void> }, "tick");
    await expect(agents.start(2)).rejects.toThrow(/Bo_2/);
    expect(tick).not.toHaveBeenCalled();
    await agents.stop();
  }, 10_000);
});
