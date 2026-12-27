/** A citizen that dies and respawns: the old action stops, and it can learn what it lost. */
import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it } from "vitest";
import { MinecraftBody } from "@civ/minecraft-adapter";
import { loadConfig } from "@civ/shared";
import { OFFLINE_2V2_ASSIGNMENTS } from "@civ/cognition/routing";
import { buildCitizenContextPack } from "./citizen-context.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const worlds: OfflinePhysicalWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

function setup() {
  const [a, b] = OFFLINE_2V2_ASSIGNMENTS.filter((x) => x.citizenId.endsWith("-a"));
  const config = loadConfig({
    DEMO_PROFILE: "none",
    LLM_PROVIDER: "none",
    LLM_ENABLED: "true",
    CLOUD_LLM_ENABLED: "false",
    HUMAN_DIRECTIVES_ENABLED: "false",
    DEMO_BULLETIN_TARGET_TOKENS: "400",
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", memberIds: [a!.citizenId] },
      { id: "south", memberIds: [b!.citizenId] },
    ]),
  });
  const world = new OfflinePhysicalWorld({ config });
  worlds.push(world);
  /** A real body over a stand-in bot, on the manager's own event bus. */
  const die = (
    carried = [
      { name: "oak_log", count: 12 },
      { name: "wooden_pickaxe", count: 1 },
    ],
    slots: Array<{ name: string; count: number } | null> = [],
    /** The server's order: the pack is emptied, then the death arrives. */
    emptiedFirst = false,
  ) => {
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      username: "GPT-A",
      players: {},
      entity: { position: new Vec3(4.5, 64, 9.2) },
      blockAt: () => null,
      inventory: { items: () => carried, slots },
      respawn: () => undefined,
      clearControlStates: () => undefined,
      setControlState: () => undefined,
    });
    const body = new MinecraftBody({
      username: "GPT-A",
      config,
      citizenId: a!.citizenId,
      events: world.manager["events"],
      reconnect: false,
      allowRespawn: true,
    });
    (body as unknown as { bindBot(b: unknown): void }).bindBot(bot);
    (body as unknown as { bot: unknown }).bot = bot;
    bot.emit("spawn");
    if (emptiedFirst) {
      bot.emit("physicsTick");
      carried = [];
    }
    bot.emit("death");
  };
  const told = (id: string) =>
    buildCitizenContextPack({ store: world.store, config, citizenId: id })
      .bulletin.lines.map((line) => line.summary)
      .join("\n");
  return { world, mine: a!.citizenId, other: b!.citizenId, die, told };
}

describe("after a death", () => {
  it("stops the action that was running when the body died", () => {
    const t = setup();
    const citizen = t.world.citizens.get(t.mine)!;
    citizen.abort = new AbortController();
    t.die();
    expect(citizen.abort.signal.aborted).toBe(true);
  });

  it("leaves another citizen's action running", () => {
    const t = setup();
    const citizen = t.world.citizens.get(t.other)!;
    citizen.abort = new AbortController();
    t.die();
    expect(citizen.abort.signal.aborted).toBe(false);
  });

  it("tells the citizen where it died and what it was carrying, and nobody else", () => {
    const t = setup();
    t.die();
    expect(t.told(t.mine)).toContain("at 4 64 9, lost 1 wooden_pickaxe, 12 oak_log");
    expect(t.told(t.other)).toBe("");
  });

  it("keeps tools and counts the rest when the line would be too long", () => {
    const t = setup();
    const filler = ["cobblestone", "dirt", "sand", "gravel", "andesite", "diorite", "granite"];
    t.die([...filler.map((name) => ({ name, count: 64 })), { name: "stone_pickaxe", count: 1 }]);
    expect(t.told(t.mine)).toMatch(/lost 1 stone_pickaxe,.* \+\d more$/);
  });

  it("counts armour and the off-hand", () => {
    const t = setup();
    const slots: Array<{ name: string; count: number } | null> = [];
    slots[6] = { name: "iron_chestplate", count: 1 };
    slots[45] = { name: "shield", count: 1 };
    t.die([], slots);
    expect(t.told(t.mine)).toContain("lost 1 iron_chestplate, 1 shield");
  });

  it("tells it also when the server empties the pack before it tells of the death", () => {
    const t = setup();
    t.die([{ name: "oak_log", count: 12 }], [], true);
    expect(t.told(t.mine)).toContain("lost 12 oak_log");
  });

  it("claims nothing about the loss when the pack already reads empty", () => {
    const t = setup();
    t.die([]);
    expect(t.told(t.mine)).toContain("you died at 4 64 9");
    expect(t.told(t.mine)).not.toContain("lost");
  });

  it("remembers it after the line has been delivered", () => {
    const t = setup();
    t.die();
    t.told(t.mine);
    const facts = t.world.store.listPersistentFacts(t.mine).map((fact) => fact.content);
    expect(facts.join("\n")).toContain("12 oak_log");
  });
});
