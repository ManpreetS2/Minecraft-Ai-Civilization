/** SIM_PERMADEATH_ENABLED decides whether citizens respawn; a respawn keeps who they are. */
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@civ/shared";
import { MinecraftBody, type MinecraftBodyOptions } from "@civ/minecraft-adapter";
import { AgentManager } from "./manager.js";
import { CivilizationStore } from "./store.js";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** A started manager whose bodies never open a socket; each gets a stand-in bot. */
async function started(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "civ-respawn-"));
  const config = loadConfig({
    DATABASE_PATH: join(dir, "state.sqlite"),
    DEMO_PROFILE: "none",
    LLM_ENABLED: "false",
    SIM_TICK_MS: "60000",
    ...env,
  });
  const store = new CivilizationStore(config.DATABASE_PATH);
  const given: MinecraftBodyOptions[] = [];
  const bots: Array<EventEmitter & { chat: string[] }> = [];
  const manager = new AgentManager(config, store, undefined, {
    bodyFactory: (options) => {
      given.push(options);
      const body = new MinecraftBody({ ...options, lockDir: dir });
      const chat: string[] = [];
      const bot = Object.assign(new EventEmitter(), {
        _client: new EventEmitter(),
        username: options.username,
        players: {},
        entities: {},
        entity: { position: { x: 1, y: 64, z: 1 } },
        inventory: { items: () => [], slots: [] },
        health: 20,
        food: 20,
        respawn: () => undefined,
        clearControlStates: () => undefined,
        setControlState: () => undefined,
        chat,
        quit: () => undefined,
        end: () => undefined,
      });
      body.connect = async () => {
        (body as unknown as { bindBot(b: unknown): void }).bindBot(bot);
        (body as unknown as { bot: unknown }).bot = bot;
        bot.emit("spawn");
        return { success: true, data: { username: options.username }, durationMs: 0 };
      };
      bots.push(bot);
      return body;
    },
  });
  stops.push(() => manager.stop());
  await manager.start(1);
  return { manager, store, given, bot: bots[0]!, id: given[0]!.citizenId! };
}

describe("the respawn setting", () => {
  it("lets citizens respawn by default", async () => {
    const t = await started({});
    expect(t.given[0]!.allowRespawn).toBe(true);
  });

  it("makes death permanent when permanent death is on", async () => {
    const t = await started({ SIM_PERMADEATH_ENABLED: "true" });
    expect(t.given[0]!.allowRespawn).toBe(false);
    t.bot.emit("death");
    expect(t.store.getCitizen(t.id)?.status).toBe("dead");
  });

  it("keeps identity, memories and relationships, logs the death and returns no items", async () => {
    const t = await started({});
    t.store.addMemory({
      id: "m1",
      citizenId: t.id,
      kind: "episodic",
      content: "Built a floor",
      importance: 0.9,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    t.store.saveRelationship({ ...t.store.getRelationship(t.id, "citizen_maya"), trust: 0.8 });
    const before = {
      citizen: t.store.getCitizen(t.id)!,
      memories: t.store.getMemories(t.id),
      relationships: t.store.listRelationships(t.id),
    };

    t.bot.emit("death");
    t.bot.emit("spawn");

    const after = t.store.getCitizen(t.id)!;
    expect([after.id, after.name, after.createdAt]).toEqual([
      before.citizen.id,
      before.citizen.name,
      before.citizen.createdAt,
    ]);
    expect(after.status).not.toBe("dead");
    expect(after.diedAt).toBeUndefined();
    expect(t.store.getMemories(t.id)).toEqual(before.memories);
    expect(t.store.listRelationships(t.id)).toEqual(before.relationships);
    const logged = t.store.listEventsAscending(100).map((event) => event.type);
    expect(logged).toContain("CitizenBodyDied");
    expect(logged).toContain("CitizenRespawned");
    // Nothing is asked of the server to give the lost items back.
    expect(t.bot.chat).toEqual([]);
  });
});
