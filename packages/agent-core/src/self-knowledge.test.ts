/**
 * Rehearsal findings: what a citizen knows about its own actions and itself, and reflexes or choices that must not spin.
 * Real tick and SQLite; the body, the physical executor and the model are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import { formatPrompt, type CognitionPrompt, type HighLevelDecision } from "@civ/cognition";
import {
  createEvent,
  fail,
  loadConfig,
  ok,
  type ActionResult,
  type BodyObservation,
} from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { inviteByChoice, joinByChoice, leaveByChoice } from "./community-config.js";
import { communityPhysicalState } from "./community-physical-state.js";
import { HUNGER_REFLEX_BACKOFF_MS } from "./failure-backoff.js";
import { AgentManager } from "./manager.js";
import { rememberedText } from "./memory-age.js";
import { noteContents } from "./own-places.js";
import type { PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { loadCitizenLastOutcome } from "./task-recovery.js";

const executed: PlannedTask[] = [];
let nextResult: (ctx: { signal?: AbortSignal }) => ActionResult | Promise<ActionResult> = () =>
  ok({}, 0);

vi.mock("./executor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./executor.js")>()),
  bodyContext: () => ({}),
  executePlan: async (ctx: { signal?: AbortSignal }, plan: PlannedTask) => {
    executed.push(plan);
    return nextResult(ctx);
  },
}));

function observation(over: Partial<BodyObservation> = {}): BodyObservation {
  return {
    username: "Atlas",
    connected: true,
    spawned: true,
    health: 20,
    food: 20,
    inventory: [],
    players: [],
    nearby: [],
    ...over,
  };
}

const choose = (goal: HighLevelDecision["goal"]): HighLevelDecision => ({
  goal,
  priority: 0.5,
  reason: `chose ${goal}`,
});

const stores: CivilizationStore[] = [];
beforeEach(() => {
  executed.length = 0;
  nextResult = () => ok({}, 0);
});
afterEach(() => {
  for (const store of stores.splice(0)) if (store.isOpen()) store.close();
});

function world(
  env: Record<string, string> = {},
  providerName = "fake-model",
  reply: (prompt: CognitionPrompt) => Promise<HighLevelDecision> = async () => choose("explore"),
) {
  const store = new CivilizationStore(":memory:");
  stores.push(store);
  const prompts: CognitionPrompt[] = [];
  const manager = new AgentManager(
    loadConfig({
      DEMO_PROFILE: "none",
      LLM_PROVIDER: "none",
      LLM_ENABLED: "true",
      LLM_COOLDOWN_MS: "3600000",
      ...env,
    }),
    store,
    {
      name: providerName,
      decide: async (prompt) => {
        prompts.push(prompt);
        return reply(prompt);
      },
    },
  );
  let seen = observation();
  const bot = { health: 20 };
  const chat = vi.fn(async () => ok({}, 0));
  const add = (id: string, name: string) => {
    const record = {
      id,
      name,
      minecraftUsername: name,
      createdAt: new Date().toISOString(),
      status: "online" as const,
      occupation: "lumberjack",
    };
    store.upsertCitizen(record);
    const citizen = {
      record,
      body: {
        connected: true,
        isDeceased: () => false,
        observe: () => seen,
        position: () => ({ x: 0, y: 64, z: 0 }),
        nearbyPlayers: () => [],
        lookAround: () => undefined,
        nearbyEntities: () => [],
        getBot: () => bot,
        chat,
      } as unknown as MinecraftBody,
      busy: false,
      lastLlmAt: Date.now(),
      lastChatAt: 0,
    } as ReturnType<AgentManager["list"]>[number];
    (manager as unknown as { citizens: Map<string, unknown> }).citizens.set(id, citizen);
    return citizen;
  };
  const atlas = add("citizen_atlas", "Atlas");
  const tick = async (citizen = atlas) => {
    await manager["tickCitizen"](citizen, store.getSettlement(), []);
    await vi.waitFor(() => expect(manager.pendingOps()).toBe(0));
  };
  const displaced = () =>
    manager.events.getRecent(100).filter((event) => event.type === "ModelChoiceDisplaced");
  return {
    store,
    manager,
    atlas,
    add,
    tick,
    displaced,
    prompts,
    chat,
    bot,
    see: (over: Partial<BodyObservation>) => (seen = observation(over)),
  };
}

const actions = () => executed.map((plan) => plan.action);

const community = {
  COMMUNITIES_JSON: JSON.stringify([
    { id: "north", memberIds: ["citizen_atlas"] },
    { id: "south", memberIds: ["citizen_maya"] },
  ]),
};

const ask = async (w: ReturnType<typeof world>, citizen = w.atlas) => {
  citizen.lastLlmAt = 0;
  await w.tick(citizen);
  return w.prompts.at(-1)!;
};

describe("a citizen remembers what it did", () => {
  it.each([
    ["a success", () => ok({}, 0), "gather_wood", "Completed gather_wood"],
    [
      "a failure",
      () => fail("MISSING_TOOL", "no pickaxe", 0, false),
      "mine_stone",
      "Task mine_stone failed: no pickaxe",
    ],
  ] as const)("recalls %s as its own memory only", async (_name, result, goal, memory) => {
    const w = world(community);
    const maya = w.add("citizen_maya", "Maya");
    nextResult = result;
    w.atlas.pendingLlm = choose(goal);
    await w.tick();
    expect(w.store.getMemories("citizen_atlas").map((m) => m.content)).toEqual([memory]);
    const atlasPrompt = await ask(w);
    expect(atlasPrompt.memories).toContain(`${memory} (less than a minute ago)`);
    expect(atlasPrompt.lastChosenActionOutcome).toMatchObject({
      task: goal,
      success: _name === "a success",
    });
    if (_name === "a failure") {
      expect(atlasPrompt.lastChosenActionOutcome?.code).toBe("MISSING_TOOL");
    }
    const mayaPrompt = await ask(w, maya);
    expect(mayaPrompt.memories.join("\n")).not.toContain(memory);
    expect(mayaPrompt.lastChosenActionOutcome).toBeUndefined();
    expect(w.prompts.at(-1)!.bulletin).not.toContain(goal);
  });
});

describe("chosen and automatic action receipts", () => {
  it("keeps the failed choice through fleeing, eating and idle ticks", async () => {
    const w = world(community);
    const maya = w.add("citizen_maya", "Maya");
    nextResult = () => fail("MISSING_TOOL", "no pickaxe", 0, false);
    w.atlas.pendingLlm = choose("mine_stone");
    await w.tick();

    nextResult = () => ok({}, 0);
    w.see({
      nearby: [
        {
          id: 7,
          name: "zombie",
          type: "mob",
          hostile: true,
          position: { x: 1, y: 64, z: 1 },
          distance: 3,
        },
      ],
    });
    await w.tick();
    expect(actions()).toContain("flee");
    w.see({ food: 6, inventory: [{ name: "bread", count: 1 }] });
    await w.tick();
    expect(actions()).toContain("eatFood");
    w.see({});
    await w.tick();
    const prompt = await ask(w);
    expect(prompt.lastChosenActionOutcome).toMatchObject({
      task: "mine_stone",
      success: false,
      code: "MISSING_TOOL",
    });
    expect(prompt.lastAutomaticActionOutcome).toMatchObject({
      task: "eat",
      success: true,
      source: "reflex",
      count: 2,
    });
    const other = await ask(w, maya);
    expect(other.lastChosenActionOutcome).toBeUndefined();
    expect(other.lastAutomaticActionOutcome).toBeUndefined();

    w.atlas.pendingLlm = choose("gather_wood");
    await w.tick();
    const next = await ask(w);
    expect(next.lastChosenActionOutcome).toMatchObject({ task: "gather_wood", success: true });
    expect(next.lastAutomaticActionOutcome).toBeUndefined();
  });

  it("never labels a reflex performed before any choice as chosen", async () => {
    const w = world(community);
    w.see({ food: 6, inventory: [{ name: "bread", count: 1 }] });
    await w.tick();
    w.see({});
    const prompt = await ask(w);
    expect(prompt.lastChosenActionOutcome).toBeUndefined();
    expect(prompt.lastAutomaticActionOutcome).toMatchObject({
      task: "eat",
      source: "reflex",
      count: 1,
    });
  });
});

describe("a citizen is told facts about itself", () => {
  it("omits a receipt before the citizen has an action result", async () => {
    expect((await ask(world(community))).lastChosenActionOutcome).toBeUndefined();
  });

  it("names its own community, or says it has none", async () => {
    const w = world(community);
    expect((await ask(w)).community).toBe("north");
    const theo = w.add("citizen_theo", "Theo");
    expect((await ask(w, theo)).community).toBe("none");
  });

  it("is told of announcing and sharing only while it belongs to a community", async () => {
    const w = world(community);
    const member = (await ask(w)).communicationGuide;
    for (const kind of ["say", "announce_to_community", "share_bulletin_line"])
      expect(member).toContain(`"kind":"${kind}"`);
    const theo = w.add("citizen_theo", "Theo");
    const alone = (await ask(w, theo)).communicationGuide;
    expect(alone).toContain('"kind":"say"');
    expect(alone).not.toMatch(/announce|share/);
  });

  it("says nothing about community where there are none", async () => {
    expect((await ask(world())).community).toBeUndefined();
  });

  it("puts the action and the reason of its own failure in its bulletin", async () => {
    const w = world(community);
    nextResult = () => fail("MISSING_TOOL", "no pickaxe", 0, false);
    w.atlas.pendingLlm = choose("mine_stone");
    await w.tick();
    expect((await ask(w)).bulletin).toContain("Task mine_stone failed: no pickaxe");
  });
});

describe("a citizen with no community is told what happened to it", () => {
  const died = {
    summary: "You died: drowned. You lost: oak_log x3",
    visibility: { class: "actor_private" },
  };
  const alone = async () => {
    const w = world();
    w.manager.events.emit(createEvent("CitizenBodyDied", died, "citizen_atlas"));
    return { w, first: await ask(w) };
  };

  it("reads of its own death once as news, and keeps it as a fact", async () => {
    const { w, first } = await alone();
    expect(first.bulletin).toContain("You died: drowned. You lost: oak_log x3");
    const next = await ask(w);
    expect(next.bulletin).not.toContain("You died");
    expect(next.memories.join()).toContain("You died: drowned. You lost: oak_log x3");
  });

  it("reads of its own failure, and nothing private to another citizen", async () => {
    const w = world();
    const maya = w.add("citizen_maya", "Maya");
    nextResult = () => fail("MISSING_TOOL", "no pickaxe", 0, false);
    w.atlas.pendingLlm = choose("mine_stone");
    await w.tick();
    expect((await ask(w)).bulletin).toContain("Task mine_stone failed: no pickaxe");
    expect(JSON.stringify(await ask(w, maya))).not.toContain("mine_stone");
  });

  it("is given no personality, objective or word about a group", async () => {
    const { w, first } = await alone();
    expect(first.personalityContext).toBeUndefined();
    expect(first.sharedObjective).toBeUndefined();
    expect(first.communicationGuide).toBeUndefined();
    expect(w.store.getCitizen("citizen_atlas")?.personalityJson).toBeUndefined();
    for (const prompt of [first, await ask(w)])
      expect(formatPrompt(prompt)).not.toMatch(/communit|member|group|personality/i);
  });

  it("has what it says carried out, or recorded as unheard", async () => {
    const w = world();
    w.add("citizen_maya", "Maya");
    const speak = async () => {
      w.atlas.pendingLlm = {
        ...choose("rest"),
        communication: { kind: "say", message: "Is anyone there?" },
      };
      await w.tick();
    };
    await speak();
    const unheard = w.manager.events.getRecent(100).filter((e) => e.type === "ActionFailed");
    expect(unheard.map((e) => e.payload.code)).toEqual(["NO_LISTENER"]);
    const whisperTo = vi.fn((to: readonly string[]) => ok({ sent: [...to] }, 0));
    Object.assign(w.atlas.body, {
      nearbyPlayers: () => [{ username: "Maya", distance: 2 }],
      whisperTo,
    });
    await speak();
    expect(whisperTo).toHaveBeenCalledWith(["Maya"], "Is anyone there?");
  });

  it("changes nothing for the heuristic provider, which is not a model", async () => {
    const w = world({}, "heuristic");
    w.see({ food: 11 });
    w.manager.events.emit(createEvent("CitizenBodyDied", died, "citizen_atlas"));
    expect((await ask(w)).bulletin).toBeUndefined();
  });
});

describe("a failed hunger reflex waits before it tries again", () => {
  it.each(["ACCESS_DENIED", "FOOD_NOT_FOUND", "TIMEOUT"] as const)(
    "after %s, even when another action ran in between",
    async (code) => {
      const w = world();
      w.see({ food: 6 });
      nextResult = () => fail(code, "no food for you", 0, true);
      await w.tick();
      await w.tick();
      expect(actions()).toEqual(["gatherFood"]);
      nextResult = () => ok({}, 0);
      w.atlas.pendingLlm = choose("explore");
      w.see({ food: 20 });
      await w.tick();
      w.atlas.pendingLlm = choose("rest");
      w.see({ food: 6 });
      await w.tick();
      w.atlas.chosen = undefined;
      await w.tick();
      expect(actions()).toEqual(["gatherFood", "wander"]);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + HUNGER_REFLEX_BACKOFF_MS + 1);
      await w.tick();
      clock.mockRestore();
      expect(actions()).toEqual(["gatherFood", "wander", "gatherFood"]);
    },
  );
});

describe("a citizen is told where its own things are", () => {
  type World = ReturnType<typeof world>;
  type Cell = [x: number, y: number, z: number];
  const solo = { SIM_PRIVATE_OWNERSHIP: "true" };
  /** The land around the citizen, which stands at 0,64,0. Beyond 100 blocks nothing is loaded. */
  const land = (w: World) => {
    const blocks = new Map<string, string>();
    Object.assign(w.bot, {
      game: { dimension: "overworld" },
      blockAt: (p: { x: number; y: number; z: number }) =>
        Math.abs(p.x) > 100
          ? null
          : { name: blocks.get(`${p.x},${p.y},${p.z}`) ?? (p.y < 64 ? "stone" : "air") },
    });
    const own = (kind: "chest" | "bed" | "farm", at: Cell, id = "citizen_atlas", block = "") => {
      blocks.set(at.join(), block || { chest: "chest", bed: "red_bed", farm: "farmland" }[kind]);
      const [x, y, z] = at;
      communityPhysicalState(w.store).forCitizen(id).registerAsset(kind, "overworld", { x, y, z });
    };
    return { blocks, own };
  };
  const told = async (w: World, citizen = w.atlas) =>
    formatPrompt(await ask(w, citizen))
      .split("\n")
      .find((line) => line.startsWith("Your own places"));

  it("names each once, nearest first, with rough distance and direction, near or far", async () => {
    const w = world(solo);
    const { own } = land(w);
    expect(await told(w)).toBeUndefined();
    own("chest", [0, 64, -5]);
    own("bed", [300, 64, 0]);
    own("bed", [301, 64, 0]);
    for (const x of [-22, -21, -20]) for (const z of [-1, 0, 1]) own("farm", [x, 63, z]);
    const line = await told(w);
    expect(line).toBe(
      "Your own places, from memory (nearest first): chest 5 blocks north; farm plot 20 blocks west; bed 301 blocks east",
    );
    expect(line).not.toMatch(/should|best|use |remember to|go /i);
  });

  it("tells what its own chest held when it last used it, until it finds that chest gone", async () => {
    const w = world(solo);
    const { blocks, own } = land(w);
    own("chest", [0, 64, -5]);
    const ctx = {
      bot: w.bot,
      body: w.atlas.body,
      citizenId: "citizen_atlas",
    } as unknown as SkillContext;
    const chest = { x: 0, y: 64, z: -5 };
    noteContents(ctx, w.store, chest, { beef: 4, oak_log: 12 });
    expect(await told(w)).toMatch(
      /chest 5 blocks north \(when you last used it, it held beef x4, oak_log x12\)$/,
    );
    noteContents(ctx, w.store, chest, {});
    expect(await told(w)).toMatch(/\(empty when you last used it\)$/);
    noteContents(ctx, w.store, chest, { beef: 4 });
    blocks.delete("0,64,-5");
    expect(await told(w)).toBeUndefined();
    // Another chest on the same spot is not the one it looked into.
    blocks.set("0,64,-5", "chest");
    expect(await told(w)).toMatch(/chest 5 blocks north$/);
  });

  it("tells at most two of each kind, and how many it left out", async () => {
    const w = world(solo);
    const { own } = land(w);
    for (const x of [10, 20, 30, 40, 50]) own("chest", [x, 64, 0]);
    own("bed", [60, 64, 0]);
    expect(await told(w)).toMatch(
      /: chest 11 blocks east; chest 21 blocks east; bed 61 blocks east; 3 more farther away left out$/,
    );
  });

  it.each([
    ["alone", solo],
    [
      "in a group",
      { COMMUNITIES_JSON: '[{"id":"north","memberIds":["citizen_atlas","citizen_maya"]}]' },
    ],
  ])("%s, never tells of another citizen's, even one it may use", async (_name, env) => {
    const w = world(env);
    const maya = w.add("citizen_maya", "Maya");
    const { own } = land(w);
    await w.tick();
    own("chest", [0, 64, -5], "citizen_maya");
    own("bed", [0, 64, 9]);
    const theirs = communityPhysicalState(w.store).forCitizen("citizen_maya");
    theirs.grantAsset(theirs.accessibleAssets()[0]!.key, "citizen_atlas");
    expect(await told(w)).toMatch(/: bed 10 blocks south$/);
    expect(await told(w, maya)).toMatch(/: chest 5 blocks north$/);
  });

  it("stops telling once it has seen that one is gone, also from far away, until it is back", async () => {
    const w = world(solo);
    const { own, blocks } = land(w);
    own("chest", [0, 64, -5]);
    own("bed", [6, 64, 0]);
    own("bed", [6, 64, 1]);
    expect(await told(w)).toMatch(/chest .*bed/);
    blocks.delete("0,64,-5");
    // Only one half of the bed can be seen from here, and it is the bed that is gone.
    blocks.delete("6,64,0");
    blocks.delete("6,64,1");
    blocks.set("5,64,1", "stone");
    blocks.set("5,65,1", "stone");
    expect(await told(w)).toBeUndefined();
    const { blockAt } = w.bot as unknown as { blockAt: () => unknown };
    Object.assign(w.bot, { blockAt: () => null });
    expect(await told(w)).toBeUndefined();
    Object.assign(w.bot, { blockAt });
    blocks.set("0,64,-5", "chest");
    expect(await told(w)).toMatch(/: chest 5 blocks north$/);
    // What it owns was never in question.
    expect(
      communityPhysicalState(w.store).forCitizen("citizen_atlas").accessibleAssets(),
    ).toHaveLength(3);
  });

  it.each([
    ["alone", solo],
    ["in a group", community],
  ])("%s, is offered withdraw only while it knows of a chest of its own", async (_name, env) => {
    const w = world(env);
    const maya = w.add("citizen_maya", "Maya");
    const { own, blocks } = land(w);
    const offered = async (citizen = w.atlas) =>
      !(await ask(w, citizen)).unavailableGoals?.includes("withdraw");
    expect(await offered()).toBe(false);
    own("chest", [0, 64, -5], "citizen_maya");
    expect(await offered()).toBe(false);
    expect(await offered(maya)).toBe(true);
    own("chest", [0, 64, 5]);
    expect(await offered()).toBe(true);
    blocks.delete("0,64,5");
    expect(await offered()).toBe(false);
  });

  it("is offered withdraw for its group's chest, which is not told as its own, until it leaves", async () => {
    const w = world({
      COMMUNITIES_JSON: '[{"id":"north","memberIds":["citizen_atlas","citizen_maya"]}]',
    });
    w.add("citizen_maya", "Maya");
    const { own } = land(w);
    await w.tick();
    const offered = async () => !(await ask(w)).unavailableGoals?.includes("withdraw");
    own("chest", [0, 64, -5], "citizen_maya");
    expect(await offered()).toBe(false);
    const theirs = communityPhysicalState(w.store).forCitizen("citizen_maya");
    theirs.shareWithGroup(theirs.accessibleAssets()[0]!.key);
    expect(await offered()).toBe(true);
    expect(await told(w)).toBeUndefined();
    leaveByChoice(w.store, "citizen_atlas");
    expect(await offered()).toBe(false);
  });

  it("reads how many it took out of its chest, and nobody else does", async () => {
    const w = world(community);
    const maya = w.add("citizen_maya", "Maya");
    nextResult = () => ok({ item: "bread", count: 4, collected: 4 }, 0);
    w.atlas.pendingLlm = { ...choose("withdraw"), targetResource: "bread", targetCount: 9 };
    await w.tick();
    expect(executed[0]).toMatchObject({ action: "withdrawItems", item: "bread", count: 9 });
    const text = formatPrompt(await ask(w));
    expect(text).toContain("withdrawItems — completed; reported collected count: 4");
    expect(text).toContain("Took 4 bread out of your own chest");
    expect(formatPrompt(await ask(w, maya))).not.toMatch(/withdraw|bread/);
  });

  it("does not learn through a wall, or from afar, that one is gone", async () => {
    const w = world(solo);
    const { own, blocks } = land(w);
    own("chest", [0, 64, -5]);
    own("bed", [40, 64, 0]);
    blocks.delete("0,64,-5");
    blocks.delete("40,64,0");
    for (const x of [-1, 0, 1]) for (const y of [64, 65, 66]) blocks.set(`${x},${y},-3`, "stone");
    expect(await told(w)).toMatch(/: chest 5 blocks north; bed 41 blocks east$/);
  });
});

describe("a step of unfinished work", () => {
  it.each([
    ["build_shelter", {}],
    ["build_shelter", { collected: 2 }],
    ["build_shelter", { complete: false }],
    ["contribute_to_project", { placedThisCall: 3 }],
    ["craft_tools", { collected: 1, unfinished: true }],
  ] as const)("%s %j is not told as completed anywhere", async (goal, data) => {
    const w = world(community);
    nextResult = () => ok(data, 0);
    w.atlas.pendingLlm = choose(goal);
    await w.tick();
    expect(executed).toHaveLength(1);
    const prompt = await ask(w);
    expect(prompt.lastChosenActionOutcome).toMatchObject({ success: true, unfinished: true });
    expect(prompt.memories).toEqual([]);
    expect(prompt.bulletin).not.toContain("TaskCompleted");
  });

  it.each(["build_shelter", "contribute_to_project"] as const)(
    "%s is told as completed when the build says so",
    async (goal) => {
      const w = world(community);
      nextResult = () => ok({ complete: true, persisted: true }, 0);
      w.atlas.pendingLlm = choose(goal);
      await w.tick();
      const prompt = await ask(w);
      expect(prompt.lastChosenActionOutcome?.success).toBe(true);
      expect(prompt.lastChosenActionOutcome?.unfinished).toBeUndefined();
      expect(prompt.bulletin).toContain("TaskCompleted");
    },
  );
});

describe("a choice that software ended", () => {
  const receipt = async (w: ReturnType<typeof world>) =>
    formatPrompt(await ask(w))
      .split("\n")
      .find((line) => line.startsWith("Your last chosen action receipt"));

  it("is told as stopped, with the reason, and only once it has stopped", async () => {
    const w = world(community);
    nextResult = () => ok({ complete: false }, 0);
    w.atlas.pendingLlm = choose("build_shelter");
    await w.tick();
    expect(w.atlas.chosen).toBeDefined();
    expect(await receipt(w)).toContain("in progress, not finished yet");
    // Asking gave it a new choice; this is one that runs until it is dropped.
    w.atlas.pendingLlm = choose("build_shelter");
    for (let i = 0; i < 3; i++) await w.tick();
    expect(w.atlas.chosen).toBeUndefined();
    const line = await receipt(w);
    expect(line).toContain("stopped, not finished; reason: 3 attempts made no progress");
    expect(line).not.toMatch(/in progress|completed/);
    // Kept across a restart.
    expect(
      loadCitizenLastOutcome(w.store, "citizen_atlas")?.promptReceipts?.lastChosenActionOutcome,
    ).toMatchObject({ stopped: "3 attempts made no progress" });
  });

  it("still says in progress while every step brings something, and completed only when complete", async () => {
    const w = world(community);
    nextResult = () => ok({ complete: false, gained: true }, 0);
    w.atlas.pendingLlm = choose("build_shelter");
    for (let i = 0; i < 6; i++) await w.tick();
    expect(w.atlas.chosen).toBeDefined();
    expect(await receipt(w)).toContain("in progress, not finished yet");
    nextResult = () => ok({ complete: true, persisted: true }, 0);
    w.atlas.pendingLlm = choose("build_shelter");
    await w.tick();
    expect(await receipt(w)).toMatch(/— completed$/);
  });
});

describe("an action that throws", () => {
  it("is told as a failure, not as the step in progress before it", async () => {
    const w = world(community);
    nextResult = () => ok({ collected: 1 }, 0);
    w.atlas.pendingLlm = choose("build_shelter");
    await w.tick();
    expect((await ask(w)).lastChosenActionOutcome).toMatchObject({ unfinished: true });
    nextResult = () => {
      throw new Error("socket at 10.0.0.1 closed");
    };
    w.atlas.pendingLlm = choose("build_shelter");
    await w.tick();
    const prompt = await ask(w);
    expect(prompt.lastChosenActionOutcome).toMatchObject({ success: false, code: "UNKNOWN" });
    expect(prompt.lastChosenActionOutcome?.unfinished).toBeUndefined();
    expect(JSON.stringify(prompt)).not.toContain("10.0.0.1");
    expect(loadCitizenLastOutcome(w.store, "citizen_atlas")?.success).toBe(false);
  });
});

describe("sleep chosen in daytime", () => {
  it("ends with that failure instead of being tried again", async () => {
    const w = world();
    nextResult = () => fail("NOT_SLEEP_TIME", "It is day", 0, true);
    w.atlas.pendingLlm = choose("sleep");
    await w.tick();
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["sleepInBed"]);
    expect(w.atlas.chosen).toBeUndefined();
  });
});

describe("a repeated memory", () => {
  it("is told once, with how often and how recently it happened", async () => {
    const w = world(community);
    nextResult = () => fail("MISSING_TOOL", "no pickaxe", 0, false);
    for (let i = 0; i < 3; i++) {
      w.atlas.pendingLlm = choose("mine_stone");
      await w.tick();
    }
    expect((await ask(w)).memories).toEqual([
      "Task mine_stone failed: no pickaxe (3 times, most recently less than a minute ago)",
    ]);
  });

  it.each([
    [1, 5, "x (5 minutes ago)"],
    [2, 1, "x (2 times, most recently 1 minute ago)"],
    [58, 90, "x (58 times, most recently 90 minutes ago)"],
    [4, 200, "x (4 times, most recently 3 hours ago)"],
  ])("%i times, %i minutes ago", (times, minutes, text) => {
    const createdAt = new Date(0).toISOString();
    expect(rememberedText({ content: "x", times, createdAt }, minutes * 60_000)).toBe(text);
  });
});

describe("goals that cannot succeed for this citizen now are not offered", () => {
  const without = async (w: ReturnType<typeof world>) =>
    [...((await ask(w)).unavailableGoals ?? [])].sort();

  /** Something to put away and to eat. */
  const carrying = {
    inventory: ["porkchop", "oak_log", "chest"].map((name) => ({ name, count: 1 })),
    food: 10,
  };

  it("offers deposit and eat only with something to put away or that can be eaten now", async () => {
    const w = world(community);
    Object.assign(w.bot, { game: { dimension: "overworld" }, blockAt: () => ({ name: "chest" }) });
    const offered = async (names: string[], food: number) => {
      w.see({ inventory: names.map((name) => ({ name, count: 1 })), food });
      const left = await without(w);
      return ["deposit", "eat"].filter((goal) => !left.includes(goal));
    };
    // With no chest there is nowhere to put anything, except with one in the bag.
    expect(await offered(["oak_log"], 5)).toEqual([]);
    expect(await offered(["chest"], 5)).toEqual([]);
    expect(await offered(["oak_log", "chest"], 5)).toEqual(["deposit"]);
    communityPhysicalState(w.store)
      .forCitizen("citizen_atlas")
      .registerAsset("chest", "overworld", { x: 0, y: 64, z: -3 });
    expect(await offered([], 5)).toEqual([]);
    // Kept in the bag by a deposit of everything.
    expect(await offered(["crafting_table", "stone_sword"], 5)).toEqual([]);
    expect(await offered(["oak_log"], 5)).toEqual(["deposit"]);
    expect(await offered(["porkchop"], 5)).toEqual(["eat"]);
    expect(await offered(["porkchop", "oak_log"], 20)).toEqual(["deposit"]);
  });

  it("offers sleep only with a bed it carries or placed", async () => {
    const w = world(community);
    Object.assign(w.bot, { game: { dimension: "overworld" }, blockAt: () => null });
    w.see(carrying);
    expect(await without(w)).toContain("sleep");
    w.see({ inventory: [{ name: "white_bed", count: 1 }] });
    expect(await without(w)).not.toContain("sleep");
    w.see(carrying);
    communityPhysicalState(w.store)
      .forCitizen("citizen_atlas")
      .registerAsset("bed", "overworld", { x: 0, y: 64, z: -3 });
    expect(await without(w)).not.toContain("sleep");
  });

  it("offers a citizen with no group nothing that needs one, until it is invited", async () => {
    const w = world(community);
    w.see(carrying);
    w.add("citizen_maya", "Maya");
    expect(await without(w)).toEqual([
      "contribute_to_project",
      "go_home",
      "join_community",
      "sleep",
      "withdraw",
    ]);

    leaveByChoice(w.store, "citizen_atlas");
    expect(await without(w)).toEqual([
      "contribute_to_project",
      "go_home",
      "invite_citizen",
      "join_community",
      "leave_community",
      "sleep",
      "withdraw",
    ]);

    inviteByChoice(w.store, "citizen_maya", "citizen_atlas");
    const invited = await ask(w);
    expect(invited.unavailableGoals).not.toContain("join_community");
    expect(invited.memories.join()).toContain("(join_community, naming Maya)");

    joinByChoice(w.store, "citizen_atlas", "citizen_maya");
    expect(await without(w)).toEqual([
      "contribute_to_project",
      "go_home",
      "join_community",
      "sleep",
      "withdraw",
    ]);
  });

  it("tells a member with an invitation what stands in the way of accepting it", async () => {
    const w = world(community);
    w.add("citizen_maya", "Maya");
    await w.tick();
    inviteByChoice(w.store, "citizen_maya", "citizen_atlas");
    const prompt = await ask(w);
    expect(prompt.unavailableGoals).toContain("join_community");
    expect(prompt.memories.join()).toContain(
      "you cannot join while you belong to another community",
    );
  });

  it("offers contribute_to_project only with a project the executor would accept", async () => {
    const w = world(community);
    w.add("citizen_maya", "Maya");
    await w.tick();
    const save = (over: object) =>
      communityPhysicalState(w.store)
        .forCitizen("citizen_atlas")
        .saveConstructionProject(
          JSON.stringify({
            type: "STRUCTURE_BUILD",
            ownerCitizenId: "citizen_atlas",
            status: "BUILDING",
            blueprintId: "workshop_cabin",
            site: { x: 0, y: 64, z: 0 },
            ...over,
          }),
        );
    save({});
    expect(await without(w)).not.toContain("contribute_to_project");
    // build_shelter's own project: the executor refuses it, build_shelter carries it on.
    for (const over of [{ type: "STARTER_SHELTER" }, { status: "COMPLETED" }]) {
      save(over);
      expect(await without(w)).toContain("contribute_to_project");
    }
  });

  it("offers a citizen that is the only one no goal that needs another, and keeps the rest", async () => {
    const w = world();
    w.see(carrying);
    expect(await without(w)).toEqual(expect.arrayContaining(["attack_citizen", "give_item"]));
    w.add("citizen_maya", "Maya");
    const both = await without(w);
    // Out of sight, or holding nothing, is not impossible: trying says so.
    for (const goal of ["attack_citizen", "give_item", "eat", "sleep", "deposit", "farm"])
      expect(both).not.toContain(goal);
  });
});
