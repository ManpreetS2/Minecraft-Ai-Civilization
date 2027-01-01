/**
 * Goals a model citizen can choose: each does only what was chosen, and reports what the world showed.
 * Real dispatch, executor and SQLite; the bot and navigation are fakes.
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { MODEL_GOALS } from "@civ/cognition";
import {
  buildCitizenBulletin,
  EventBus,
  type ActionResult,
  type SettlementState,
  type SimEvent,
} from "@civ/shared";
import { attackHostile, gatherSeeds, obtainItem, type SkillContext } from "@civ/skills";
import { applyCommunityConfig, inviteByChoice, joinByChoice } from "./community-config.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import { completionMemoryForTask, executePlan } from "./executor.js";
import { dispatchCognitionGoal } from "./goal-dispatch.js";
import { claimHome } from "./homes.js";
import { ownPlaces, ownShelter } from "./own-places.js";
import { planCitizen, type PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";

/** What a walk to a place does; by default it arrives without the citizen moving. */
const walks = vi.hoisted(() => ({ to: undefined as undefined | ((place: Vec3) => void) }));

vi.mock("@civ/minecraft-adapter", async (importOriginal) => {
  const done = async (_bot?: unknown, place?: Vec3) => {
    if (place) walks.to?.(place);
    return { success: true, data: {}, durationMs: 0 };
  };
  return {
    ...(await importOriginal<typeof import("@civ/minecraft-adapter")>()),
    navigationBackend: () => ({
      navigateTo: done,
      navigateNear: done,
      navigateToPosition: done,
      navigateToInteractWithBlock: done,
      navigateToPlaceBlock: done,
    }),
  };
});

vi.mock("@civ/skills", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@civ/skills")>()),
  obtainItem: vi.fn(async () => ({ success: true, data: {}, durationMs: 0 })),
  attackHostile: vi.fn(async () => ({ success: true, data: {}, durationMs: 0 })),
  gatherSeeds: vi.fn(),
}));

const stores: CivilizationStore[] = [];
afterEach(() => {
  walks.to = undefined;
  for (const store of stores.splice(0)) store.close();
});

const audit = { actor: "orchestrator-config" as const, reason: "test setup" };
const config = {
  COMMUNITIES_JSON: JSON.stringify([
    { id: "north", name: "North", memberIds: ["citizen_atlas"] },
    { id: "south", name: "South", memberIds: ["citizen_maya"] },
  ]),
};

/** With `alone` there are no communities, and the run asked for private ownership. */
function world(alone = false) {
  const store = new CivilizationStore(":memory:");
  stores.push(store);
  for (const [id, name] of [
    ["citizen_atlas", "Atlas"],
    ["citizen_maya", "Maya"],
  ] as const)
    store.upsertCitizen({
      id,
      name,
      minecraftUsername: name,
      createdAt: new Date().toISOString(),
      status: "online",
    });
  if (alone) store.enablePrivateOwnership();
  else applyCommunityConfig(store, config);

  const blocks = new Map<string, string>();
  const key = (p: { x: number; y: number; z: number }) => `${p.x},${p.y},${p.z}`;
  const blockAt = (p: Vec3) => {
    const name = blocks.get(key(p)) ?? (p.y < 64 ? "stone" : "air");
    return {
      name,
      position: p,
      boundingBox: name === "air" ? "empty" : "block",
    };
  };
  const items: Array<{ name: string; count: number; type: number; slot: number }> = [];
  const slots: unknown[] = [];
  const maya = { id: 2, type: "player", position: new Vec3(2, 64, 0) };
  const self = { id: 1, position: new Vec3(0, 64, 0), yaw: 0 };
  const entities: Record<number, unknown> = { 1: self, 2: maya };
  let visible = true;
  const bot = Object.assign(new EventEmitter(), {
    entity: self,
    entities,
    players: { Maya: { entity: maya } },
    health: 20,
    food: 10,
    time: { timeOfDay: 15_000 },
    game: { dimension: "overworld" },
    isRaining: false,
    isSleeping: false,
    registry: { itemsByName: {}, blocksByName: {} },
    inventory: {
      items: () => items.filter((i) => i.count > 0),
      slots,
      inventoryStart: 9,
      inventoryEnd: 45,
    },
    blockAt,
    findBlocks: ({ matching }: { matching: (block: { name: string }) => boolean }) =>
      [...blocks]
        .filter(([, name]) => matching({ name }))
        .map(([at]) => new Vec3(...(at.split(",").map(Number) as [number, number, number]))),
    lookAt: async () => {},
    look: async () => {},
    equip: async () => {},
    attack: vi.fn(),
    consume: vi.fn(async () => {}),
    toss: vi.fn(async (_type: number, _meta: null, count: number) => {
      items[0]!.count -= count;
    }),
    tossStack: vi.fn(async (stack: { count: number }) => {
      stack.count = 0;
    }),
    placeBlock: async (reference: { position: Vec3 }, face: Vec3) => {
      const at = reference.position.plus(face);
      const held = items.find((i) => /_bed$|^chest$/.test(i.name))!;
      blocks.set(key(at), held.name);
      if (held.name !== "chest") blocks.set(key(at.offset(1, 0, 0)), held.name);
      held.count -= 1;
    },
    sleep: vi.fn(async () => {
      bot.isSleeping = true;
      setTimeout(() => bot.emit("wake"), 1);
    }),
    wake: async () => {
      bot.isSleeping = false;
    },
  });
  const ctx = {
    citizenId: "citizen_atlas",
    bot,
    body: {
      position: () => self.position,
      nearbyEntities: () => [],
      nearbyPlayers: () =>
        visible ? [{ username: "Maya", position: maya.position, distance: 2 }] : [],
      trackEntity: () => {},
      clearTrackedEntity: () => {},
      unreachable: { has: () => false },
      observe: () => ({ inventory: [] }),
    },
  } as unknown as SkillContext;

  const plan = (llmGoal: string, over: Partial<PlannedTask> = {}): PlannedTask => {
    const mapped = dispatchCognitionGoal(llmGoal);
    if ("unsupported" in mapped) throw new Error(`unsupported ${llmGoal}`);
    return {
      goal: llmGoal,
      task: mapped.task,
      action: mapped.action,
      source: "llm",
      reason: "chosen",
      priority: 0.8,
      ...over,
    };
  };
  const events = new EventBus();
  const run = (goal: string, over?: Partial<PlannedTask>): Promise<ActionResult> =>
    executePlan(ctx, plan(goal, over), store, events);
  const give = (name: string, count: number) => {
    const slot = 9 + items.length;
    const item = { name, count, type: items.length + 1, slot };
    items.push(item);
    slots[slot] = item;
  };
  /** Maya's own view of the same world, with Atlas two blocks away. */
  const asMaya = (goal: string, over?: Partial<PlannedTask>) => {
    const view = Object.assign(Object.create(bot) as typeof bot, {
      entity: maya,
      players: { Atlas: { entity: self } },
      entities,
    });
    return executePlan(
      {
        ...ctx,
        citizenId: "citizen_maya",
        bot: view,
        body: {
          ...ctx.body,
          position: () => maya.position,
          nearbyPlayers: () =>
            visible ? [{ username: "Atlas", position: self.position, distance: 2 }] : [],
        },
      } as unknown as SkillContext,
      plan(goal, over),
      store,
      events,
    );
  };
  return {
    asMaya,
    store,
    bot,
    ctx,
    run,
    plan,
    events,
    blocks,
    items,
    give,
    maya,
    hide: () => (visible = false),
    communityOf: (id = "citizen_atlas") => store.getCommunityDirectory().communityOf(id),
  };
}

const code = (result: ActionResult) => (result.success ? "ok" : result.code);

describe("model goals", () => {
  it("offers a model only goals that dispatch to real work", () => {
    for (const goal of MODEL_GOALS) {
      const mapped = dispatchCognitionGoal(goal);
      // rest is the choice to do nothing: the planner idles on it, so there is no work to dispatch.
      expect("unsupported" in mapped || (mapped.deferred && goal !== "rest"), goal).toBeFalsy();
    }
  });

  it("carries the named citizen, item and count into the plan", () => {
    const planned = planCitizen({
      citizenId: "citizen_atlas",
      observation: {
        username: "Atlas",
        connected: true,
        spawned: true,
        inventory: [],
        players: [],
        nearby: [],
      },
      settlement: { needs: [] } as unknown as SettlementState,
      assignedNeeds: [],
      modelDriven: true,
      llmGoal: "give_item",
      llmReason: "share",
      llmTargetCitizen: "Maya",
      llmTargetResource: "bread",
      llmTargetCount: 3,
    });
    expect(planned).toMatchObject({
      action: "giveItem",
      targetName: "Maya",
      item: "bread",
      count: 3,
    });
  });

  it("never lets anything but the citizen's own choice attack, give, sleep, leave or join", async () => {
    const w = world();
    for (const goal of [
      "attack_citizen",
      "give_item",
      "sleep",
      "leave_community",
      "join_community",
      "invite_citizen",
    ]) {
      const result = await w.run(goal, { source: "planner", targetName: "Maya", item: "bread" });
      expect(code(result), goal).toBe("ACCESS_DENIED");
    }
    expect(w.bot.attack).not.toHaveBeenCalled();
    expect(w.communityOf()).toBe("north");
  });
});

describe("eat", () => {
  it("fails when nothing was observed to be eaten, and succeeds when hunger rose", async () => {
    const w = world();
    w.give("bread", 2);
    expect(code(await w.run("eat"))).toBe("VERIFY_FAILED");
    w.bot.consume.mockImplementation(async () => {
      w.bot.food = 15;
    });
    expect(code(await w.run("eat"))).toBe("ok");
  });
});

describe("give_item", () => {
  type World = ReturnType<typeof world>;
  /** Shows the thrown stack leaving Atlas's hand, then `then` once the server would let it be picked up. */
  const throwing = (w: World, then: (drop: object) => void) =>
    w.bot.tossStack.mockImplementation(async (stack: { name?: string; count: number }) => {
      const contents = { name: stack.name, count: stack.count };
      stack.count = 0;
      const drop = {
        id: 9,
        position: new Vec3(0, 65.32, 0),
        getDroppedItem: () => contents,
      };
      w.bot.emit("entitySpawn", drop);
      w.bot.emit("itemDrop", drop);
      setTimeout(() => then(drop), 5);
    });
  const taken = (w: World, by: { id: number }) => (drop: object) => {
    w.bot.emit("playerCollect", by, drop);
    w.bot.emit("entityGone", drop);
  };
  const gifts = (w: World) => {
    const seen: SimEvent[] = [];
    w.events.on((event) => {
      w.store.appendEvent(event);
      if (event.type === "ItemTransferCompleted") seen.push(event);
    });
    return seen;
  };
  const bulletin = (w: World, reader: string) =>
    buildCitizenBulletin({
      readerCitizenId: reader,
      events: w.store.listEventsAscending(50),
      alreadyDeliveredIds: new Set(),
      directory: w.store.getCommunityDirectory(),
    }).text;

  it("records one gift, for the two who took part only, when the named citizen took all of it", async () => {
    const w = world();
    const recorded = gifts(w);
    w.give("bread", 2);
    throwing(w, taken(w, w.maya));
    const result = await w.run("give_item", { targetName: "maya", item: "bread", count: 2 });
    expect(result).toMatchObject({ success: true, data: { item: "bread", count: 2 } });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      citizenId: "citizen_atlas",
      payload: { item: "bread", count: 2, giver: "citizen_atlas", receiver: "citizen_maya" },
    });
    for (const id of ["citizen_atlas", "citizen_maya"])
      expect(bulletin(w, id)).toContain("gave 2 bread to Maya");
    expect(bulletin(w, "citizen_nia")).not.toContain("bread");
    // Nothing is left to give, so trying again records nothing more.
    await w.run("give_item", { targetName: "maya", item: "bread", count: 2 });
    expect(recorded).toHaveLength(1);
  });

  it("records no gift when someone else took it or the server handed it back", async () => {
    for (const spoil of ["other", "refused"]) {
      const w = world();
      const recorded = gifts(w);
      w.give("bread", 2);
      throwing(w, (drop) => {
        if (spoil === "refused") w.items[0]!.count = 2;
        taken(w, spoil === "other" ? { id: 3 } : w.maya)(drop);
      });
      const result = await w.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
      expect(code(result), spoil).toBe("TRANSFER_INCOMPLETE");
      expect(recorded, spoil).toEqual([]);
    }
  });

  it("does not take another bread the citizen picked up for the one that was thrown", async () => {
    const w = world();
    const recorded = gifts(w);
    w.give("bread", 2);
    throwing(w, () =>
      taken(w, w.maya)({ id: 10, getDroppedItem: () => ({ name: "bread", count: 2 }) }),
    );
    const result = await w.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
    expect(code(result)).toBe("TRANSFER_INCOMPLETE");
    expect(recorded).toEqual([]);
  }, 10_000);

  it("reports a throw nobody picked up as a failure", async () => {
    const w = world();
    w.give("bread", 2);
    const result = await w.run("give_item", { targetName: "Maya", item: "bread" });
    expect(code(result)).toBe("TRANSFER_INCOMPLETE");
  }, 10_000);

  /** Where Atlas and Maya are at each look: Atlas looks once before every walk and once after it. */
  const walking = (w: World, looks: Array<[atlas: number, maya: number]>) => {
    let look = -1;
    const at = () => looks[Math.min(look, looks.length - 1)]!;
    Object.assign(w.ctx.body, {
      nearbyPlayers: () => {
        look += 1;
        return [{ username: "Maya", position: new Vec3(at()[1], 64, 0), distance: 2 }];
      },
      position: () => new Vec3(at()[0], 64, 0),
    });
  };

  it("goes after a citizen that walks on, and gives up when it cannot catch up", async () => {
    const w = world();
    const recorded = gifts(w);
    w.give("bread", 2);
    throwing(w, taken(w, w.maya));
    walking(w, [
      [0, 10],
      [9, 16],
      [15, 16],
    ]);
    const given = await w.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
    expect(code(given)).toBe("ok");
    expect(recorded).toHaveLength(1);

    const away = world();
    away.give("bread", 2);
    walking(away, [[0, 10]]);
    const missed = await away.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
    expect(missed).toMatchObject({ code: "TARGET_UNREACHABLE", error: "Maya moved away" });
    expect(away.bot.tossStack).not.toHaveBeenCalled();
  });

  it("throws nothing when the other citizen is gone on arrival, or its own body died on the way", async () => {
    for (const [spoil, expected] of [
      ["gone", "ENTITY_NOT_FOUND"],
      ["died", "CANCELLED"],
    ]) {
      const w = world();
      const recorded = gifts(w);
      w.give("bread", 2);
      const abort = new AbortController();
      let looks = 0;
      Object.assign(w.ctx, { signal: abort.signal });
      Object.assign(w.ctx.body, {
        nearbyPlayers: () => {
          looks += 1;
          if (spoil === "died") abort.abort();
          return looks > 1 && spoil === "gone"
            ? []
            : [{ username: "Maya", position: w.maya.position, distance: 2 }];
        },
      });
      const result = await w.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
      expect(code(result), spoil).toBe(expected);
      expect(w.bot.tossStack, spoil).not.toHaveBeenCalled();
      expect(recorded, spoil).toEqual([]);
    }
  });

  it("does not find a citizen behind a wall", async () => {
    const w = world();
    w.give("bread", 1);
    w.blocks.set("1,65,0", "stone");
    const result = await w.run("give_item", { targetName: "Maya", item: "bread" });
    expect(code(result)).toBe("ENTITY_NOT_FOUND");
    expect(w.bot.tossStack).not.toHaveBeenCalled();
  });

  it("is remembered by both, and by nobody else", async () => {
    const w = world();
    gifts(w);
    w.give("bread", 2);
    throwing(w, taken(w, w.maya));
    await w.run("give_item", { targetName: "Maya", item: "bread", count: 2 });
    const remembers = (id: string) => w.store.getMemories(id).map((memory) => memory.content);
    expect(remembers("citizen_atlas")).toEqual(["Atlas gave 2 bread to Maya"]);
    expect(remembers("citizen_maya")).toEqual(["Atlas gave 2 bread to Maya"]);
    expect(remembers("citizen_nia")).toEqual([]);
  });

  it("refuses an unheld item or a citizen it cannot perceive, and throws nothing", async () => {
    const w = world();
    expect(code(await w.run("give_item", { targetName: "Maya", item: "bread" }))).toBe(
      "ITEM_NOT_FOUND",
    );
    w.give("bread", 1);
    w.hide();
    expect(code(await w.run("give_item", { targetName: "Maya", item: "bread" }))).toBe(
      "ENTITY_NOT_FOUND",
    );
    expect(w.bot.toss).not.toHaveBeenCalled();
    expect(w.bot.tossStack).not.toHaveBeenCalled();
  });
});

describe("attack_citizen", () => {
  it("fights the named visible citizen and succeeds on an observed death", async () => {
    const w = world();
    w.bot.attack.mockImplementation(() => {
      w.bot.emit("entityHurt", w.maya);
      w.bot.emit("entityDead", w.maya);
    });
    const result = await w.run("attack_citizen", { targetName: "Maya" });
    expect(result).toMatchObject({ success: true, data: { hits: 1, killed: true } });
    expect(w.bot.listenerCount("entityDead")).toBe(0);
  });

  it("does not call swinging a success", async () => {
    const w = world();
    w.bot.attack.mockImplementation(() => {
      w.bot.health = 4;
    });
    expect(code(await w.run("attack_citizen", { targetName: "Maya" }))).toBe("VERIFY_FAILED");
    expect(w.bot.attack).toHaveBeenCalledTimes(1);
  });

  it("never strikes a citizen out of sight, behind a wall, or a player who is not a citizen", async () => {
    const w = world();
    w.blocks.set("1,65,0", "stone");
    expect(code(await w.run("attack_citizen", { targetName: "Maya" }))).toBe("ENTITY_NOT_FOUND");
    w.blocks.clear();
    expect(code(await w.run("attack_citizen", { targetName: "Steve" }))).toBe("ENTITY_NOT_FOUND");
    w.hide();
    expect(code(await w.run("attack_citizen", { targetName: "Maya" }))).toBe("ENTITY_NOT_FOUND");
    expect(w.bot.attack).not.toHaveBeenCalled();
  });
});

describe("leave_community and join_community", () => {
  it("leaves with loss of access, joins a seen citizen's community, and survives a restart", async () => {
    const w = world();
    const chest = { x: 5, y: 64, z: 5 };
    const maya = communityPhysicalState(w.store).forCitizen("citizen_maya");
    maya.registerAsset("chest", "overworld", chest);
    maya.grantAsset(physicalBlockKey("overworld", chest), "citizen_atlas");
    const atlas = communityPhysicalState(w.store).forCitizen("citizen_atlas");
    const table = { x: 6, y: 64, z: 6 };
    atlas.registerAsset("crafting_table", "overworld", table);

    expect(code(await w.run("join_community", { targetName: "Maya" }))).toBe("CLAIM_CONFLICT");
    expect(code(await w.run("leave_community"))).toBe("ok");
    expect(w.communityOf()).toBeUndefined();
    expect(code(await w.run("leave_community"))).toBe("INVALID_ARGUMENT");
    // Its own table stayed with the community. Maya's personal permission to use her chest was never its community's.
    const kept = communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets();
    expect(kept.map((asset) => asset.kind)).toEqual(["chest"]);
    applyCommunityConfig(w.store, config);
    expect(w.communityOf()).toBeUndefined();

    expect(code(await w.asMaya("invite_citizen", { targetName: "Atlas" }))).toBe("ok");
    expect(code(await w.run("join_community", { targetName: "Maya" }))).toBe("ok");
    expect(w.communityOf()).toBe("south");
    // Nothing of the old community comes along.
    expect(communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets()).toEqual(
      [chest].map((position) => expect.objectContaining({ position })),
    );
    expect(() => applyCommunityConfig(w.store, config)).not.toThrow();
    expect(w.communityOf()).toBe("south");
    expect(w.store.listCommunityAudit().filter((row) => row.actor === "citizen-choice")).toEqual([
      expect.objectContaining({ action: "remove_member", communityId: "north" }),
      expect.objectContaining({ action: "add_member", communityId: "south" }),
    ]);
  });

  it("tells the remaining members that one left, without its reason, and nobody else", async () => {
    const w = world();
    for (const [id, name] of [
      ["citizen_nia", "Nia"],
      ["citizen_omar", "Omar"],
    ] as const) {
      w.store.upsertCitizen({
        id,
        name,
        minecraftUsername: name,
        createdAt: new Date().toISOString(),
        status: "online",
      });
      w.store.addCommunityMember("north", id, audit);
    }
    w.events.on((event) => w.store.appendEvent(event));
    const reason = "I do not trust Nia";
    expect(code(await w.run("leave_community", { reason }))).toBe("ok");
    const told = "Atlas left north";
    for (const id of ["citizen_atlas", "citizen_maya", "citizen_nia", "citizen_omar"]) {
      const remains = id === "citizen_nia" || id === "citizen_omar";
      const { text } = buildCitizenBulletin({
        readerCitizenId: id,
        events: w.store.listEventsAscending(50),
        alreadyDeliveredIds: new Set(),
        directory: w.store.getCommunityDirectory(),
      });
      const memories = w.store.getMemories(id).map((memory) => memory.content);
      expect(memories, id).toEqual(remains ? [told] : []);
      expect(text.includes(told), id).toBe(remains);
      if (id !== "citizen_atlas") expect(text).not.toContain(reason);
    }
    // The last one out leaves nobody to tell, and a refused attempt is no news.
    await w.asMaya("leave_community");
    await w.run("leave_community");
    const news = w.store.listEventsAscending(50).filter((e) => e.type === "CommunityLeft");
    expect(news).toHaveLength(1);
    expect(JSON.stringify(news)).not.toContain(reason);
  });

  it("revokes what a community's members had granted to the one who leaves", async () => {
    const w = world();
    const chest = { x: 5, y: 64, z: 5 };
    w.store.upsertCitizen({
      id: "citizen_nia",
      name: "Nia",
      minecraftUsername: "Nia",
      createdAt: new Date().toISOString(),
      status: "online",
    });
    w.store.addCommunityMember("north", "citizen_nia", audit);
    const nia = communityPhysicalState(w.store).forCitizen("citizen_nia");
    nia.registerAsset("chest", "overworld", chest);
    nia.grantAsset(physicalBlockKey("overworld", chest), "citizen_atlas");
    await w.run("leave_community");
    await w.asMaya("invite_citizen", { targetName: "Atlas" });
    await w.run("join_community", { targetName: "Maya" });
    expect(w.communityOf()).toBe("south");
    expect(communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets()).toEqual(
      [],
    );
  });
});

describe("sleep", () => {
  const roof = (w: ReturnType<typeof world>) => {
    for (let x = -3; x <= 3; x += 1)
      for (let z = -3; z <= 3; z += 1) w.blocks.set(`${x},66,${z}`, "oak_planks");
  };

  it("places the held bed under a roof, owns both halves and sleeps in it, then reuses it", async () => {
    const w = world();
    roof(w);
    w.give("red_bed", 1);
    expect(code(await w.run("sleep"))).toBe("ok");
    const beds = communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets();
    expect(beds.map((bed) => bed.kind)).toEqual(["bed", "bed"]);
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(w.bot.sleep).toHaveBeenCalledTimes(2);
  });

  // On a real server a citizen put its chest on the floor plan of its own shelter, which then could never be finished.
  it.each([
    ["sleep", "red_bed"],
    ["deposit", "chest"],
  ])("to %s, puts no %s where the shelter it is building goes", async (goal, item) => {
    const w = world();
    roof(w);
    w.give(item, 1);
    w.give("cobblestone", 5);
    const site = { x: 1, y: 64, z: -1 };
    const project = { blueprintId: "basic_shelter_v1", facing: "south", status: "BLOCKED", site };
    communityPhysicalState(w.store)
      .forCitizen("citizen_atlas")
      .saveConstructionProject(JSON.stringify(project));
    await w.run(goal);
    const put = [...w.blocks].filter(([, name]) => name === item).map(([at]) => at.split(","));
    expect(put.length).toBeGreaterThan(0);
    for (const [x, , z] of put.map((at) => at.map(Number) as [number, number, number]))
      expect(x >= 1 && x < 5 && z >= -1 && z < 2, `${item} at ${x} ${z}`).toBe(false);
  });

  it("never uses another citizen's bed, claimed or placed", async () => {
    const w = world();
    w.blocks.set("3,64,0", "red_bed");
    w.blocks.set("0,64,3", "blue_bed");
    claimHome(w.store, {
      citizenId: "citizen_maya",
      bed: { x: 3, y: 64, z: 0 },
      origin: { x: 3, y: 64, z: 0 },
    });
    communityPhysicalState(w.store)
      .forCitizen("citizen_maya")
      .registerAsset("bed", "overworld", { x: 0, y: 64, z: 3 });
    expect(code(await w.run("sleep"))).toBe("BED_MISSING");
    expect(w.bot.sleep).not.toHaveBeenCalled();
  });

  // Tables that were broken since: the records are still there, the blocks are not.
  it.each([
    ["its own, it places the bed", "citizen_atlas", "ok"],
    ["another citizen's, it does not", "citizen_maya", "ACCESS_DENIED"],
  ])("where a table is gone that was %s", async (_, owner, outcome) => {
    const w = world();
    roof(w);
    w.give("red_bed", 1);
    const tables = communityPhysicalState(w.store).forCitizen(owner);
    for (let x = -4; x <= 4; x += 1)
      for (let z = -4; z <= 4; z += 1)
        tables.registerAsset("crafting_table", "overworld", { x, y: 64, z });
    expect(code(await w.run("sleep"))).toBe(outcome);
  });

  it("places nothing by day", async () => {
    const w = world();
    roof(w);
    w.give("red_bed", 1);
    w.bot.time.timeOfDay = 1_000;
    expect(code(await w.run("sleep"))).toBe("NOT_SLEEP_TIME");
    expect(w.items[0]!.count).toBe(1);
  });
});

describe("farm", () => {
  it("fails truthfully with no water nearby and claims no land", async () => {
    const w = world();
    expect(code(await w.run("farm"))).toBe("SITE_UNSUITABLE");
    expect(communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets()).toEqual(
      [],
    );
  });
});

describe("craft_tools and defend", () => {
  it("makes planks of the wood it holds when no wood is named", async () => {
    const w = world();
    w.store.db.exec("DELETE FROM community_members; DELETE FROM communities");
    w.give("birch_log", 3);
    for (const [asked, made] of [
      ["plank", "birch_planks"],
      ["wooden planks", "birch_planks"],
      ["oak_planks", "oak_planks"],
    ] as const) {
      vi.mocked(obtainItem).mockClear();
      await w.run("craft_tools", { item: asked });
      expect(vi.mocked(obtainItem).mock.calls[0]?.[1], asked).toBe(made);
    }
  });

  it("is told how far its own shelter is, and nothing before there is one", () => {
    const w = world();
    expect(ownShelter(w.ctx, w.store)).toBeUndefined();
    const save = (project: object) =>
      communityPhysicalState(w.store)
        .forCitizen("citizen_atlas")
        .saveConstructionProject(JSON.stringify(project));
    const project = { type: "STARTER_SHELTER", site: { x: 4, y: 64, z: 0 }, placed: 5, total: 44 };
    save({ ...project, status: "BUILDING" });
    expect(ownShelter(w.ctx, w.store)).toMatchObject({ placed: 5, total: 44, finished: false });
    save({ ...project, placed: 44, status: "COMPLETED" });
    expect(ownShelter(w.ctx, w.store)).toMatchObject({ finished: true, at: { direction: "east" } });
    save({ ...project, status: "CANCELLED" });
    expect(ownShelter(w.ctx, w.store)).toBeUndefined();
  });

  it("crafts one more of the item the citizen named, even when one is held", async () => {
    const w = world();
    w.give("wooden_hoe", 1);
    w.store.db.exec("DELETE FROM community_members; DELETE FROM communities");
    await w.run("craft_tools", { item: "wooden_hoe" });
    expect(vi.mocked(obtainItem)).toHaveBeenCalledWith(expect.anything(), "wooden_hoe", 2);
  });

  it("fights the nearby hostile mob rather than swinging once, and never a citizen", async () => {
    const w = world();
    w.ctx.body.nearbyEntities = () =>
      [{ id: 7, name: "zombie", hostile: true, distance: 3 }] as never;
    await w.run("defend");
    expect(vi.mocked(attackHostile)).toHaveBeenCalledWith(expect.anything(), ["zombie"], {
      stopAtHealth: 6,
    });
    expect(w.bot.attack).not.toHaveBeenCalled();
  });

  it("leaves a mob further off alone when it is in water", async () => {
    vi.mocked(attackHostile).mockClear();
    const w = world();
    w.ctx.body.nearbyEntities = ((reach: number) =>
      [
        { id: 7, name: "drowned", hostile: true, distance: 16, position: { x: 16, y: 64, z: 0 } },
      ].filter((mob) => mob.distance <= reach)) as never;
    w.blocks.set("16,64,0", "water");
    expect(code(await w.run("defend"))).toBe("ENTITY_NOT_FOUND");
    expect(vi.mocked(attackHostile)).not.toHaveBeenCalled();
  });

  it("fights the nearest mob that may be fought when a creeper is nearer", async () => {
    vi.mocked(attackHostile).mockClear();
    const w = world();
    w.ctx.body.nearbyEntities = () =>
      [
        { id: 7, name: "creeper", hostile: true, distance: 3, position: { x: 3, y: 64, z: 0 } },
        { id: 8, name: "zombie", hostile: true, distance: 5, position: { x: 5, y: 64, z: 0 } },
      ] as never;
    await w.run("defend");
    expect(vi.mocked(attackHostile)).toHaveBeenCalledWith(expect.anything(), ["zombie"], {
      stopAtHealth: 6,
    });
  });

  it("goes for a hostile mob in sight further off, but not for one behind a wall", async () => {
    vi.mocked(attackHostile).mockClear();
    const w = world();
    const mobs = [
      { id: 7, name: "zombie", hostile: true, distance: 16, position: { x: 16, y: 64, z: 0 } },
      { id: 8, name: "zombie", hostile: true, distance: 18, position: { x: 0, y: 64, z: 18 } },
    ];
    w.ctx.body.nearbyEntities = ((reach: number) =>
      mobs.filter((mob) => mob.distance <= reach)) as never;
    const wall = (x: number, z: number) => {
      for (const y of [64, 65, 66]) w.blocks.set(`${x},${y},${z}`, "stone");
    };
    for (const z of [-1, 0, 1]) wall(8, z);
    expect(code(await w.run("defend"))).toBe("ok");
    expect(vi.mocked(attackHostile)).toHaveBeenCalledWith(expect.anything(), ["zombie"], {
      stopAtHealth: 6,
      entityId: 8,
      stayDry: true,
    });
    for (const x of [-1, 0, 1]) wall(x, 8);
    expect(code(await w.run("defend"))).toBe("ENTITY_NOT_FOUND");
    expect(vi.mocked(attackHostile)).toHaveBeenCalledTimes(1);
  });
});

describe("an invitation to a community", () => {
  const outsider = async () => {
    const w = world();
    await w.run("leave_community");
    return w;
  };
  const join = async (w: ReturnType<typeof world>) =>
    code(await w.run("join_community", { targetName: "Maya" }));

  it("is needed to join: asking without one changes nothing", async () => {
    const w = await outsider();
    expect(await join(w)).toBe("ACCESS_DENIED");
    expect(w.communityOf()).toBeUndefined();
  });

  it("is only for a citizen the member can see, and only a member can give it", async () => {
    const w = await outsider();
    w.blocks.set("1,65,0", "stone");
    expect(code(await w.asMaya("invite_citizen", { targetName: "Atlas" }))).toBe(
      "ENTITY_NOT_FOUND",
    );
    w.blocks.clear();
    expect(code(await w.run("invite_citizen", { targetName: "Maya" }))).toBe("ACCESS_DENIED");
    w.hide();
    expect(code(await w.asMaya("invite_citizen", { targetName: "Atlas" }))).toBe(
      "ENTITY_NOT_FOUND",
    );
    expect(await join(w)).toBe("ACCESS_DENIED");
  });

  it("tells the one who invited, and nobody else, that it was accepted", async () => {
    const w = await outsider();
    w.events.on((event) => w.store.appendEvent(event));
    await w.asMaya("invite_citizen", { targetName: "Atlas" });
    expect(w.store.getMemories("citizen_maya")).toEqual([]);
    expect(await join(w)).toBe("ok");
    const told = "Atlas accepted Maya's invitation and joined south";
    for (const id of ["citizen_atlas", "citizen_maya", "citizen_nia"]) {
      const memories = w.store.getMemories(id).map((memory) => memory.content);
      const bulletin = buildCitizenBulletin({
        readerCitizenId: id,
        events: w.store.listEventsAscending(50),
        alreadyDeliveredIds: new Set(),
        directory: w.store.getCommunityDirectory(),
      }).text;
      expect(memories, id).toEqual(id === "citizen_nia" ? [] : [told]);
      expect(bulletin.includes(told), id).toBe(id !== "citizen_nia");
    }
  });

  it("expires, lapses when the inviter leaves, and works once", async () => {
    const w = await outsider();
    // Given just over ten minutes ago.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 10 * 60_000 - 1 });
    try {
      await w.asMaya("invite_citizen", { targetName: "Atlas" });
    } finally {
      vi.useRealTimers();
    }
    expect(await join(w)).toBe("ACCESS_DENIED");
    await w.asMaya("invite_citizen", { targetName: "Atlas" });
    await w.asMaya("leave_community");
    expect(await join(w)).toBe("ACCESS_DENIED");

    const again = await outsider();
    await again.asMaya("invite_citizen", { targetName: "Atlas" });
    expect(await join(again)).toBe("ok");
    await again.run("leave_community");
    expect(await join(again)).toBe("ACCESS_DENIED");
  });
});

describe("the owner's configuration still revokes", () => {
  const northEmpty = {
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", name: "North", memberIds: [] },
      { id: "south", name: "South", memberIds: ["citizen_maya"] },
    ]),
  };

  const lists = (north: string[], south: string[]) => ({
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", name: "North", memberIds: north },
      { id: "south", name: "South", memberIds: south },
    ]),
  });

  it("applies a move and the other removals in one edit, and a move back", () => {
    const w = world();
    w.store.addCommunityMember("north", "citizen_nia", audit);
    applyCommunityConfig(w.store, lists(["citizen_atlas", "citizen_nia"], ["citizen_maya"]));

    applyCommunityConfig(w.store, lists([], ["citizen_maya", "citizen_atlas"]));
    expect(w.communityOf()).toBe("south");
    expect(w.communityOf("citizen_nia")).toBeUndefined();

    applyCommunityConfig(w.store, lists(["citizen_atlas"], ["citizen_maya"]));
    expect(w.communityOf()).toBe("north");
  });

  it("removes a citizen taken out of memberIds although it had rejoined by choice", async () => {
    const w = world();
    w.store.upsertCitizen({
      id: "citizen_nia",
      name: "Nia",
      minecraftUsername: "Nia",
      createdAt: new Date().toISOString(),
      status: "online",
    });
    await w.run("leave_community");
    // Atlas comes back to north by choice.
    w.store.addCommunityMember("north", "citizen_nia", audit);
    inviteByChoice(w.store, "citizen_nia", "citizen_atlas");
    joinByChoice(w.store, "citizen_atlas", "citizen_nia");
    expect(w.communityOf()).toBe("north");

    applyCommunityConfig(w.store, northEmpty);
    expect(w.communityOf()).toBeUndefined();
    // Another member's invitation cannot undo the owner's removal.
    w.store.addCommunityMember("north", "citizen_nia", {
      actor: "orchestrator-config",
      reason: "test setup",
    });
    inviteByChoice(w.store, "citizen_nia", "citizen_atlas");
    expect(joinByChoice(w.store, "citizen_atlas", "citizen_nia")).toBeUndefined();
    applyCommunityConfig(w.store, northEmpty);
    expect(w.communityOf()).toBeUndefined();
  });
});

describe("an edit to the configuration wins over an earlier choice", () => {
  const file = (north: string[] | null, south: string[]) => ({
    COMMUNITIES_JSON: JSON.stringify([
      ...(north ? [{ id: "north", name: "North", memberIds: north }] : []),
      { id: "south", name: "South", memberIds: south },
    ]),
  });
  const usual = file(["citizen_atlas", "citizen_nia"], ["citizen_maya"]);

  async function afterLeaving() {
    const w = world();
    w.store.addCommunityMember("north", "citizen_nia", audit);
    applyCommunityConfig(w.store, usual);
    await w.run("leave_community");
    expect(w.communityOf()).toBeUndefined();
    return w;
  }

  it("keeps the choice across restarts while the file is unchanged", async () => {
    const w = await afterLeaving();
    applyCommunityConfig(w.store, usual);
    applyCommunityConfig(w.store, usual);
    expect(w.communityOf()).toBeUndefined();
  });

  it("brings back a citizen who is unlisted and then listed again", async () => {
    const w = await afterLeaving();
    applyCommunityConfig(w.store, file(["citizen_nia"], ["citizen_maya"]));
    expect(w.communityOf()).toBeUndefined();
    applyCommunityConfig(w.store, usual);
    expect(w.communityOf()).toBe("north");
    expect(w.store.membershipChosenByCitizen("citizen_atlas")).toBe(false);
  });

  it("moves a citizen who left to the community that now lists it", async () => {
    const w = await afterLeaving();
    applyCommunityConfig(w.store, file(["citizen_nia"], ["citizen_maya", "citizen_atlas"]));
    expect(w.communityOf()).toBe("south");
  });

  it("does not treat a renamed community as newly listing those who left it", async () => {
    const w = await afterLeaving();
    w.store.removeCommunityMember("north", "citizen_nia", {
      actor: "citizen-choice",
      reason: "test setup",
    });
    const renamed = {
      COMMUNITIES_JSON: usual.COMMUNITIES_JSON.replace('"id":"north"', '"id":"arctic"'),
    };
    applyCommunityConfig(w.store, renamed);
    expect(w.communityOf()).toBeUndefined();
    expect(w.communityOf("citizen_nia")).toBeUndefined();
  });

  it("records the owner's word when the citizen is already where the edit lists it", async () => {
    const w = await afterLeaving();
    inviteByChoice(w.store, "citizen_maya", "citizen_atlas");
    joinByChoice(w.store, "citizen_atlas", "citizen_maya");
    const revision = w.store.membershipRevision("citizen_atlas");
    applyCommunityConfig(w.store, file(["citizen_nia"], ["citizen_maya", "citizen_atlas"]));
    expect(w.communityOf()).toBe("south");
    expect(w.store.membershipChosenByCitizen("citizen_atlas")).toBe(false);
    // Nothing moved, so work and homes tied to the membership stay valid.
    expect(w.store.membershipRevision("citizen_atlas")).toBe(revision);
  });

  it("still lets members of a dropped community be invited back", async () => {
    const w = await afterLeaving();
    applyCommunityConfig(w.store, file(null, ["citizen_maya"]));
    w.store.removeCommunityMember("north", "citizen_nia", {
      actor: "citizen-choice",
      reason: "test setup",
    });
    w.store.addCommunityMember("north", "citizen_maya_friend", audit);
    inviteByChoice(w.store, "citizen_maya_friend", "citizen_nia");
    expect(joinByChoice(w.store, "citizen_nia", "citizen_maya_friend")).toBe("north");
  });

  it("treats an emptied list as taking everyone out", async () => {
    const w = await afterLeaving();
    inviteByChoice(w.store, "citizen_maya", "citizen_atlas");
    joinByChoice(w.store, "citizen_atlas", "citizen_maya");
    applyCommunityConfig(w.store, { COMMUNITIES_JSON: "[]" });
    expect(w.communityOf()).toBeUndefined();
  });

  it.each([
    ["from its list", file(["citizen_nia"], ["citizen_maya"])],
    ["with its whole community", file(null, ["citizen_maya"])],
  ])("removes a citizen taken %s although it joined another by choice", async (_name, edit) => {
    const w = await afterLeaving();
    inviteByChoice(w.store, "citizen_maya", "citizen_atlas");
    joinByChoice(w.store, "citizen_atlas", "citizen_maya");
    expect(w.communityOf()).toBe("south");
    applyCommunityConfig(w.store, edit);
    expect(w.communityOf()).toBeUndefined();
    expect(w.store.membershipChosenByCitizen("citizen_atlas")).toBe(false);
  });
});

describe("an attack stays on the body that was chosen", () => {
  const respawn = (w: ReturnType<typeof world>, event: "entityDead" | "entityGone") => {
    w.bot.attack.mockImplementation(() => {
      w.bot.emit(event, w.maya);
      const next = { ...w.maya, position: new Vec3(2, 64, 0) };
      w.bot.entities[w.maya.id] = next;
      w.bot.players.Maya = { entity: next };
    });
  };

  it.each(["entityDead", "entityGone"] as const)(
    "never follows the citizen into a new body after %s",
    async (event) => {
      const w = world();
      respawn(w, event);
      await w.run("attack_citizen", { targetName: "Maya" });
      expect(w.bot.attack).toHaveBeenCalledTimes(1);
    },
  );

  it("stops at once when the action is aborted", async () => {
    const w = world();
    const abort = new AbortController();
    w.ctx.signal = abort.signal;
    w.bot.attack.mockImplementation(() => abort.abort());
    expect(code(await w.run("attack_citizen", { targetName: "Maya" }))).toBe("CANCELLED");
    expect(w.bot.attack).toHaveBeenCalledTimes(1);
  });

  it("says so when health is too low to swing", async () => {
    const w = world();
    w.bot.health = 4;
    const result = await w.run("attack_citizen", { targetName: "Maya" });
    expect(result).toMatchObject({ success: false, code: "ATTACK_FAILED" });
    expect(result.success ? "" : result.error).toMatch(/health/i);
    expect(w.bot.attack).not.toHaveBeenCalled();
  });
});

describe("a citizen in a run without communities", () => {
  const own = (w: ReturnType<typeof world>, id = "citizen_atlas") =>
    communityPhysicalState(w.store).forCitizen(id);
  const kinds = (w: ReturnType<typeof world>) =>
    own(w)
      .accessibleAssets()
      .map((asset) => asset.kind);
  const plot = (w: ReturnType<typeof world>, soil: string) => {
    for (let x = 1; x <= 3; x += 1)
      for (let z = 1; z <= 3; z += 1) w.blocks.set(`${x},63,${z}`, soil);
    w.blocks.set("4,63,2", "water");
    w.give("wooden_hoe", 1);
    w.give("wheat_seeds", 9);
  };

  it("sleeps again in the bed it placed", async () => {
    const w = world(true);
    for (let x = -3; x <= 3; x += 1)
      for (let z = -3; z <= 3; z += 1) w.blocks.set(`${x},66,${z}`, "oak_planks");
    w.give("red_bed", 1);
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(kinds(w)).toEqual(["bed", "bed"]);
    expect(w.store.hasCommunities()).toBe(false);
  });

  it("sleeps in its bed in the open, as the game allows", async () => {
    const w = world(true);
    w.give("red_bed", 1);
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(kinds(w)).toEqual(["bed", "bed"]);
  });

  it("looks for seeds when only seeds are missing, then farms, or says there were none", async () => {
    const w = world(true);
    plot(w, "farmland");
    const seeds = w.items.find((item) => item.name === "wheat_seeds")!;
    seeds.count = 0;
    vi.mocked(gatherSeeds).mockResolvedValueOnce({
      success: false,
      code: "ITEM_NOT_FOUND",
      error: "No seeds, and no grass nearby to get them from",
      durationMs: 0,
      retryable: true,
    });
    expect(await w.run("farm")).toMatchObject({
      success: false,
      error: expect.stringMatching(/no grass nearby/),
    });
    vi.mocked(gatherSeeds).mockImplementationOnce(async () => {
      seeds.count = 2;
      return { success: true, data: { collected: 2, broken: 5 }, durationMs: 0 };
    });
    await w.run("farm");
    expect(gatherSeeds).toHaveBeenCalledTimes(2);
    expect(kinds(w)).toContain("farm");
  });

  it("puts its held chest down to deposit, only where a chest may stand, and owns it", async () => {
    const w = world(true);
    w.give("oak_log", 3);
    w.give("chest", 1);
    // In the open the placement rule refuses it, and nothing is put down.
    expect(code(await w.run("deposit"))).toBe("PURPOSELESS_PLACEMENT");
    expect(kinds(w)).toEqual([]);
    for (const z of [-1, 1]) w.blocks.set(`1,64,${z}`, "oak_planks");
    const inside: Array<{ name: string; count: number; type: number }> = [];
    Object.assign(w.bot, {
      openContainer: async () => ({
        containerItems: () => inside,
        deposit: async (type: number, _meta: null, count: number) => {
          const held = w.items.find((item) => item.type === type)!;
          held.count -= count;
          inside.push({ name: held.name, count, type });
        },
        close: () => {},
      }),
    });
    expect(await w.run("deposit")).toMatchObject({ success: true });
    expect(inside).toMatchObject([{ name: "oak_log", count: 3 }]);
    expect(w.items.find((item) => item.name === "oak_log")!.count).toBe(0);
    expect(w.blocks.get("1,64,0")).toBe("chest");
    expect(kinds(w)).toEqual(["chest"]);
  });

  it.each([
    ["beside another citizen's chest", { "2,64,0": "chest" }],
    ["beside a trapped chest", { "2,64,0": "trapped_chest" }],
    ["under a solid block, where it could not open", { "1,65,0": "stone" }],
    ["in a doorway", { "1,65,-1": "oak_planks", "1,65,1": "oak_planks" }],
  ])("puts no chest %s", async (_where, extra) => {
    const w = world(true);
    w.give("oak_log", 3);
    w.give("chest", 1);
    for (const z of [-1, 1]) w.blocks.set(`1,64,${z}`, "oak_planks");
    for (const [at, name] of Object.entries(extra)) w.blocks.set(at, name);
    const before = new Map(w.blocks);
    expect((await w.run("deposit")).success).toBe(false);
    expect(w.blocks).toEqual(before);
    expect(kinds(w)).toEqual([]);
  });

  it.each(["the_nether", "minecraft:the_end"])("puts no bed down in %s", async (dimension) => {
    const w = world(true);
    w.bot.game.dimension = dimension;
    w.give("red_bed", 1);
    w.blocks.set("1,66,0", "oak_planks");
    expect(await w.run("sleep")).toMatchObject({
      success: false,
      error: expect.stringMatching(/explode/),
    });
    expect([...w.blocks.values()]).not.toContain("red_bed");
    expect(w.bot.sleep).not.toHaveBeenCalled();
  });

  /** Blocks load only near the citizen, and one walk gets it 90 blocks further, or as far as `wall`. */
  const wideWorld = (w: ReturnType<typeof world>, wall = Infinity) => {
    const near = w.bot.blockAt;
    const self = w.bot.entity.position;
    const loaded = (at: Vec3) => Math.abs(at.x - self.x) <= 64;
    Object.assign(w.bot, {
      blockAt: (at: Vec3) => (loaded(at) ? near(at) : null),
    });
    walks.to = (place) => {
      const step = Math.max(-90, Math.min(90, place.x - self.x));
      self.x = Math.min(wall, self.x + step);
    };
    return self;
  };
  const openChest = (w: ReturnType<typeof world>, took = () => {}) => {
    const inside: Record<string, number> = {};
    Object.assign(w.bot, {
      openContainer: async () => ({
        containerItems: () =>
          // As in the game, no stack is larger than 64.
          Object.entries(inside).flatMap(([name, held], i) =>
            Array.from({ length: Math.ceil(held / 64) }, (_, n) => ({
              name,
              count: Math.min(64, held - n * 64),
              type: 100 + i,
            })),
          ),
        deposit: async (type: number, _meta: null, count: number) => {
          const held = w.items.find((item) => item.type === type)!;
          held.count -= count;
          inside[held.name] = (inside[held.name] ?? 0) + count;
        },
        withdraw: async (type: number, _meta: null, count: number) => {
          const [name, held] = Object.entries(inside)[type - 100]!;
          if (held < count) throw new Error("missing item");
          inside[name] = held - count;
          const stack = w.items.find((item) => item.name === name && item.count + count <= 64);
          if (stack) stack.count += count;
          else w.give(name, count);
          took();
        },
        close: () => {},
      }),
    });
    return inside;
  };

  it("puts away only the item it named, and all it does not keep on it when it named none", async () => {
    const w = world(true);
    w.blocks.set("2,64,0", "chest");
    own(w).registerAsset("chest", "overworld", { x: 2, y: 64, z: 0 });
    w.give("cobblestone", 40);
    w.give("wooden_pickaxe", 1);
    w.give("bread", 11);
    const inside = openChest(w);
    expect(code(await w.run("deposit", { item: "cobblestone", count: 30 }))).toBe("ok");
    expect(inside).toEqual({ cobblestone: 30 });
    expect((await w.run("deposit", { item: "iron_ingot" })).success).toBe(false);
    expect(inside).toEqual({ cobblestone: 30 });
    expect(code(await w.run("deposit", { item: "cobblestone", count: 64 }))).toBe("ok");
    expect(inside).toEqual({ cobblestone: 40 });
    expect(code(await w.run("deposit"))).toBe("ok");
    expect(inside).toEqual({ cobblestone: 40, bread: 3 });
    // The tool and some food stay on it, unless it names them.
    expect(code(await w.run("deposit"))).toBe("ITEM_NOT_FOUND");
    expect(code(await w.run("deposit", { item: "wooden_pickaxe" }))).toBe("ok");
    expect(inside).toEqual({ cobblestone: 40, bread: 3, wooden_pickaxe: 1 });
  });

  it("walks back to its own chest when that is out of sight, and to the nearest of two", async () => {
    const w = world(true);
    const self = wideWorld(w);
    for (const x of [-300, 200]) {
      w.blocks.set(`${x},64,0`, "chest");
      own(w).registerAsset("chest", "overworld", { x, y: 64, z: 0 });
    }
    w.give("cobblestone", 40);
    const inside = openChest(w);
    expect(code(await w.run("deposit", { item: "cobblestone" }))).toBe("ok");
    expect(inside).toEqual({ cobblestone: 40 });
    expect(self.x).toBeGreaterThan(150);
  });

  it("says that it could not get back to its chest, and goes to nobody else's", async () => {
    const w = world(true);
    const self = wideWorld(w, 30);
    w.give("cobblestone", 40);
    own(w, "citizen_maya").registerAsset("chest", "overworld", { x: 200, y: 64, z: 0 });
    expect(code(await w.run("deposit"))).toBe("CONTAINER_NOT_FOUND");
    expect(self.x).toBe(0);
    own(w).registerAsset("chest", "overworld", { x: 210, y: 64, z: 0 });
    expect(await w.run("deposit")).toMatchObject({
      success: false,
      error: expect.stringMatching(/^Could not get back to my chest/),
    });
  });

  describe("withdraw", () => {
    const chestAt = (w: ReturnType<typeof world>, x: number, id = "citizen_atlas") => {
      w.blocks.set(`${x},64,0`, "chest");
      own(w, id).registerAsset("chest", "overworld", { x, y: 64, z: 0 });
    };
    const heldOf = (w: ReturnType<typeof world>, name: string) =>
      w.items.filter((i) => i.name === name).reduce((sum, i) => sum + i.count, 0);

    it.each([
      [{ bread: 9, dirt: 3 }, 4, 4],
      [{ bread: 9, dirt: 3 }, 20, 9],
      [{ bread: 9, dirt: 3 }, undefined, 9],
    ])("from %j, asking for %s, takes and reports %i", async (stored, count, took) => {
      const w = world(true);
      chestAt(w, 2);
      const inside = openChest(w);
      Object.assign(inside, stored);
      const result = await w.run("withdraw", { item: "bread", count });
      expect(result).toMatchObject({
        success: true,
        data: { item: "bread", count: took, collected: took },
      });
      expect(completionMemoryForTask("withdraw", result)).toBe(
        `Took ${took} bread out of your own chest`,
      );
      expect(heldOf(w, "bread")).toBe(took);
      expect(inside).toEqual({ bread: 9 - took, dirt: 3 });
    });

    it("says what its chest holds when the item is not in it, and takes nothing", async () => {
      const w = world(true);
      chestAt(w, 2);
      const inside = openChest(w);
      inside.dirt = 3;
      expect(await w.run("withdraw", { item: "bread", count: 2 })).toMatchObject({
        success: false,
        code: "ITEM_NOT_FOUND",
        error: "Your own chest holds no bread; it holds dirt x3",
      });
      expect(code(await w.run("withdraw", { count: 2 }))).toBe("INVALID_ARGUMENT");
      expect(inside).toEqual({ dirt: 3 });
      expect(w.items).toEqual([]);
    });

    it("takes only what fits, and says so when nothing does", async () => {
      const w = world(true);
      chestAt(w, 2);
      const inside = openChest(w);
      inside.bread = 9;
      for (let i = 0; i < 35; i++) w.give("dirt", 64);
      w.give("bread", 60);
      expect(await w.run("withdraw", { item: "bread", count: 9 })).toMatchObject({
        success: true,
        data: { count: 4 },
      });
      expect(inside.bread).toBe(5);
      expect(code(await w.run("withdraw", { item: "bread", count: 9 }))).toBe("INVENTORY_FULL");
      expect(inside.bread).toBe(5);
    });

    it("reports what it had taken when it is stopped halfway, and neither loses nor adds any", async () => {
      const w = world(true);
      chestAt(w, 2);
      const stop = new AbortController();
      const inside = openChest(w, () => stop.abort());
      inside.cobblestone = 100;
      w.ctx.signal = stop.signal;
      const result = await w.run("withdraw", { item: "cobblestone", count: 100 });
      expect(result).toMatchObject({ success: true, data: { count: 64 } });
      expect([heldOf(w, "cobblestone"), inside.cobblestone]).toEqual([64, 36]);
    });

    it.each([true, false])(
      "never opens another citizen's chest, not even one it was let into (alone: %s)",
      async (alone) => {
        const w = world(alone);
        chestAt(w, 2, "citizen_maya");
        const theirs = own(w, "citizen_maya");
        theirs.grantAsset(theirs.accessibleAssets()[0]!.key, "citizen_atlas");
        const inside = openChest(w);
        inside.bread = 9;
        expect(code(await w.run("withdraw", { item: "bread" }))).toBe("CONTAINER_NOT_FOUND");
        expect(inside).toEqual({ bread: 9 });
      },
    );

    it("does not reach into a neighbour's chest joined to its own", async () => {
      const w = world(true);
      chestAt(w, 2);
      chestAt(w, 3, "citizen_maya");
      const inside = openChest(w);
      inside.bread = 9;
      expect(code(await w.run("withdraw", { item: "bread" }))).toBe("ACCESS_DENIED");
      expect(inside).toEqual({ bread: 9 });
    });

    it("walks back to its far-off chest, and forgets one that is gone", async () => {
      const w = world(true);
      const self = wideWorld(w);
      chestAt(w, 200);
      const inside = openChest(w);
      inside.bread = 9;
      expect(code(await w.run("withdraw", { item: "bread", count: 1 }))).toBe("ok");
      expect(self.x).toBeGreaterThan(150);
      self.x = 0;
      w.blocks.delete("200,64,0");
      expect(await w.run("withdraw", { item: "bread" })).toMatchObject({
        code: "CONTAINER_NOT_FOUND",
        error: "Your own chest is no longer there",
      });
      expect(ownPlaces(w.ctx, w.store)).toEqual([]);
    });
  });

  it("knows its chest or bed is gone after going there in vain, and does not go again", async () => {
    const w = world(true);
    const self = wideWorld(w);
    w.give("cobblestone", 4);
    own(w).registerAsset("chest", "overworld", { x: 200, y: 64, z: 0 });
    own(w).registerAsset("bed", "overworld", { x: 220, y: 64, z: 0 });
    const kindsKnown = () => ownPlaces(w.ctx, w.store).map((place) => place.kind);
    expect(kindsKnown()).toEqual(["chest", "bed"]);
    expect(code(await w.run("deposit"))).toBe("CONTAINER_NOT_FOUND");
    expect(self.x).toBeGreaterThan(150);
    expect(kindsKnown()).toEqual(["bed"]);
    self.x = 0;
    expect(code(await w.run("deposit"))).toBe("CONTAINER_NOT_FOUND");
    expect(self.x).toBe(0);
    self.x = 200;
    expect(code(await w.run("sleep"))).toBe("BED_MISSING");
    expect(kindsKnown()).toEqual([]);
  });

  it("walks back to its own bed when it has no other", async () => {
    const w = world(true);
    const self = wideWorld(w);
    w.blocks.set("250,64,0", "red_bed");
    own(w).registerAsset("bed", "overworld", { x: 250, y: 64, z: 0 });
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(self.x).toBeGreaterThan(200);
  });

  it("starts a plot where it is when its own is too far to walk back to", async () => {
    const w = world(true);
    const self = wideWorld(w);
    plot(w, "farmland");
    own(w).registerAsset("farm", "overworld", { x: 900, y: 63, z: 0 });
    await w.run("farm", { target: { x: 900, y: 63, z: 0 } });
    expect(self.x).toBeLessThan(50);
    expect(kinds(w).length).toBeGreaterThan(1);
  });

  it("gets seeds from grass when it chooses to make some", async () => {
    const w = world(true);
    vi.mocked(gatherSeeds).mockClear();
    vi.mocked(gatherSeeds).mockResolvedValueOnce({
      success: true,
      data: { collected: 2, broken: 5 },
      durationMs: 0,
    });
    expect(code(await w.run("craft_tools", { item: "wheat_seeds" }))).toBe("ok");
    expect(gatherSeeds).toHaveBeenCalledTimes(1);
  });

  it("says there are no sheep when it wants a bed and has no wool", async () => {
    const w = world(true);
    expect(await w.run("craft_tools", { item: "white_bed" })).toMatchObject({
      success: false,
      error: expect.stringMatching(/^3 white_wool needed and 0 held; no more sheep/),
    });
  });

  it("puts no chest down with nothing to store, nor when it did not choose to deposit", async () => {
    const w = world(true);
    for (const z of [-1, 1]) w.blocks.set(`1,64,${z}`, "oak_planks");
    w.give("chest", 1);
    expect(code(await w.run("deposit"))).toBe("CONTAINER_NOT_FOUND");
    w.give("oak_log", 3);
    expect(code(await w.run("deposit", { source: "planner" }))).toBe("CONTAINER_NOT_FOUND");
    expect(kinds(w)).toEqual([]);
  });

  it("uses no bed it did not place, whether another's or nobody's", async () => {
    const w = world(true);
    w.blocks.set("3,64,0", "red_bed");
    w.blocks.set("0,64,3", "blue_bed");
    own(w, "citizen_maya").registerAsset("bed", "overworld", { x: 0, y: 64, z: 3 });
    expect(code(await w.run("sleep"))).toBe("BED_MISSING");
    expect(w.bot.sleep).not.toHaveBeenCalled();
  });

  it("owns the plot it works", async () => {
    const w = world(true);
    plot(w, "farmland");
    await w.run("farm");
    expect(kinds(w)).toEqual(Array(9).fill("farm"));
  });

  it("does not farm a plot another citizen owns", async () => {
    const w = world(true);
    plot(w, "dirt");
    own(w, "citizen_maya").registerAsset("farm", "overworld", { x: 2, y: 63, z: 2 });
    expect(code(await w.run("farm"))).toBe("ACCESS_DENIED");
    expect(kinds(w)).toEqual([]);
  });

  it("still has no community to use", async () => {
    const w = world(true);
    for (const goal of ["leave_community", "invite_citizen", "contribute_to_project"])
      expect((await w.run(goal, { targetName: "Maya" })).success, goal).toBe(false);
  });
});

describe("what is not the citizen's", () => {
  it("does not claim a bed beside the one it placed", async () => {
    const w = world();
    for (let x = -3; x <= 3; x += 1)
      for (let z = -3; z <= 3; z += 1) w.blocks.set(`${x},66,${z}`, "oak_planks");
    // Someone's unrecorded bed of the same colour, next to the first cell tried.
    w.blocks.set("1,64,1", "red_bed");
    w.give("red_bed", 1);
    await w.run("sleep");
    const mine = communityPhysicalState(w.store)
      .forCitizen("citizen_atlas")
      .accessibleAssets()
      .map((asset) => `${asset.position.x},${asset.position.z}`);
    expect(mine.sort()).toEqual(["1,0", "2,0"]);
  });

  it("does not farm a plot another citizen owns", async () => {
    const w = world();
    for (let x = 1; x <= 3; x += 1)
      for (let z = 1; z <= 3; z += 1) w.blocks.set(`${x},63,${z}`, "dirt");
    w.blocks.set("4,63,2", "water");
    communityPhysicalState(w.store)
      .forCitizen("citizen_maya")
      .registerAsset("farm", "overworld", { x: 2, y: 63, z: 2 });
    w.give("wooden_hoe", 1);
    w.give("wheat_seeds", 9);
    expect(code(await w.run("farm"))).toBe("ACCESS_DENIED");
    expect(communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets()).toEqual(
      [],
    );
  });

  it("lets a citizen that left its community still farm, sleep and eat with its own things", async () => {
    const w = world();
    const member = communityPhysicalState(w.store).forCitizen("citizen_atlas");
    const chest = { x: 30, y: 64, z: 30 };
    member.registerAsset("chest", "overworld", chest);
    member.registerAsset("crafting_table", "overworld", { x: 31, y: 64, z: 30 });
    await w.run("leave_community");
    const alone = () => communityPhysicalState(w.store).forCitizen("citizen_atlas");
    // What it placed as a member stays behind, except its own chest.
    const kept = [expect.objectContaining({ kind: "chest", position: chest })];
    expect(alone().accessibleAssets()).toEqual(kept);

    for (let x = -3; x <= 3; x += 1)
      for (let z = -3; z <= 3; z += 1) w.blocks.set(`${x},66,${z}`, "oak_planks");
    w.give("red_bed", 1);
    expect(code(await w.run("sleep"))).toBe("ok");
    expect(
      alone()
        .accessibleAssets()
        .map((asset) => asset.kind),
    ).toContain("bed");
    // A former neighbour's things are as closed to it as before.
    communityPhysicalState(w.store)
      .forCitizen("citizen_maya")
      .registerAsset("chest", "overworld", { x: 5, y: 64, z: 5 });
    expect(
      alone()
        .accessibleAssets()
        .filter((asset) => asset.kind === "chest"),
    ).toEqual(kept);
    expect((await w.run("contribute_to_project")).success).toBe(false);
  });

  it("refuses none of the solo skills for lack of a community after leaving", async () => {
    const w = world();
    await w.run("leave_community");
    for (const goal of [
      "gather_wood",
      "gather_food",
      "mine_stone",
      "craft_tools",
      "farm",
      "build_shelter",
    ])
      expect(code(await w.run(goal)), goal).not.toBe("ACCESS_DENIED");
  });
});
