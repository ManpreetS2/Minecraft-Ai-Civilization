/**
 * A model-driven citizen does what it chose, or nothing: software may only step in with a bounded emergency reflex, and says so.
 * Real tick and SQLite; the body, the physical executor and the model are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import { HeuristicProvider, type CognitionPrompt, type HighLevelDecision } from "@civ/cognition";
import {
  createEvent,
  fail,
  loadConfig,
  ok,
  type ActionResult,
  type BodyObservation,
} from "@civ/shared";
import { inviteByChoice, standingInvitations } from "./community-config.js";
import { AgentManager } from "./manager.js";
import { planCitizen, type PlannedTask, type PlannerInput } from "./planner.js";
import { CivilizationStore } from "./store.js";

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

const zombie = (distance: number) => ({
  id: 1,
  name: "zombie",
  type: "mob",
  hostile: true,
  position: { x: distance, y: 64, z: 0 },
  distance,
});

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

describe("a model citizen's choice is kept until it completes, fails or is replaced", () => {
  it("does nothing of its own while the citizen has not chosen", async () => {
    const w = world();
    await w.tick();
    await w.tick();
    expect(actions()).toEqual([]);
  });

  it("keeps the goal across ticks while the work is unfinished, then idles once it completes", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("build_shelter");
    nextResult = () => ok({ complete: false }, 0);
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["buildShelter", "buildShelter"]);
    nextResult = () => ok({ complete: true }, 0);
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["buildShelter", "buildShelter", "buildShelter"]);
  });

  it("ends the goal when it fails, without choosing a corrective for the citizen", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("mine_stone");
    nextResult = () => fail("MISSING_TOOL", "no pickaxe", 0, false);
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["mineBlock"]);
  });

  it("is replaced by a newer decision, and survives a cancelled attempt", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("gather_wood");
    nextResult = () => fail("CANCELLED", "stopped", 0, true);
    await w.tick();
    await w.tick();
    w.atlas.pendingLlm = choose("gather_food");
    await w.tick();
    expect(executed.map((plan) => plan.task)).toEqual([
      "gather_wood",
      "gather_wood",
      "gather_food",
    ]);
  });

  it("logs each time a reflex displaces the choice, then returns to it", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("gather_wood");
    w.see({ nearby: [zombie(5)] });
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["flee", "flee"]);
    expect(w.displaced().map((event) => event.payload)).toEqual([
      expect.objectContaining({ goal: "gather_wood", action: "flee" }),
      expect.objectContaining({ goal: "gather_wood", action: "flee" }),
    ]);
    w.see({});
    await w.tick();
    expect(actions()).toEqual(["flee", "flee", "mineBlock"]);
  });

  it("executes a chosen attack on a named citizen in a community world", async () => {
    const w = world();
    w.store.upsertCommunity("north", "North", { actor: "orchestrator-config", reason: "test" });
    w.atlas.pendingLlm = { ...choose("attack_citizen"), targetCitizenId: "Maya" };
    await w.tick();
    expect(executed).toEqual([
      expect.objectContaining({ action: "attackCitizen", targetName: "Maya", source: "llm" }),
    ]);
  });

  const communities = (w: ReturnType<typeof world>) => {
    const audit = { actor: "orchestrator-config" as const, reason: "test" };
    w.store.upsertCommunity("north", "North", audit);
    w.store.addCommunityMember("north", "citizen_atlas", audit);
  };

  it("never resumes an attack that a reflex displaced", async () => {
    const w = world();
    communities(w);
    w.atlas.pendingLlm = { ...choose("attack_citizen"), targetCitizenId: "Maya" };
    w.see({ nearby: [zombie(5)] });
    await w.tick();
    w.see({});
    await w.tick();
    expect(actions()).toEqual(["flee"]);
    expect(w.displaced().length).toBeGreaterThan(0);
  });

  it("never resumes an attack that was interrupted", async () => {
    const w = world();
    communities(w);
    w.atlas.pendingLlm = { ...choose("attack_citizen"), targetCitizenId: "Maya" };
    nextResult = () => fail("CANCELLED", "stopped", 0, true);
    await w.tick();
    await w.tick();
    expect(actions()).toEqual(["attackCitizen"]);
  });

  it("does nothing at all, for as long as it is the choice, when the citizen chose rest", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("rest");
    w.see({ food: 7, isNight: true });
    await w.tick();
    await w.tick();
    expect(actions()).toEqual([]);
    expect(w.atlas.record.currentGoal).toBe("rest");
    w.atlas.pendingLlm = choose("explore");
    await w.tick();
    expect(actions()).toEqual(["wander"]);
  });

  it("delivers an invitation to the invited citizen's prompt and no other", async () => {
    const w = world({ LLM_COOLDOWN_MS: "0" });
    communities(w);
    const maya = w.add("citizen_maya", "Maya");
    const nia = w.add("citizen_nia", "Nia");
    inviteByChoice(w.store, "citizen_atlas", "citizen_maya");
    for (const citizen of [maya, nia]) {
      citizen.lastLlmAt = 0;
      await w.tick(citizen);
    }
    const told = (name: string) =>
      w.prompts
        .filter((prompt) => prompt.citizenName === name)
        .some((prompt) => prompt.memories.some((line) => /Atlas invited you/.test(line)));
    expect(told("Maya")).toBe(true);
    expect(told("Nia")).toBe(false);
  });

  it("names the current members of its own group to a citizen, and nobody else's", async () => {
    const w = world({ LLM_COOLDOWN_MS: "0" });
    communities(w);
    const nia = w.add("citizen_nia", "Nia");
    w.add("citizen_maya", "Maya");
    const audit = { actor: "orchestrator-config" as const, reason: "test" };
    const known = async (citizen: typeof nia) => {
      citizen.lastLlmAt = 0;
      citizen.busy = false;
      await w.tick(citizen);
      return w.prompts.at(-1)!;
    };
    w.store.addCommunityMember("north", "citizen_nia", audit);
    expect((await known(w.atlas)).communityMembers).toEqual(["Nia"]);
    expect((await known(nia)).communityMembers).toEqual(["Atlas"]);
    w.store.removeCommunityMember("north", "citizen_nia", audit);
    expect((await known(w.atlas)).communityMembers).toEqual([]);
    const alone = await known(nia);
    expect(alone.community).toBe("none");
    expect(alone.communityMembers).toBeUndefined();
  });

  const dies = (
    w: ReturnType<typeof world>,
    id: string,
    type: "CitizenDied" | "CitizenBodyDied",
  ) => {
    const dead = w.manager.list().find((citizen) => citizen.record.id === id)!;
    Object.assign(dead.body, { markDeceased: () => {} });
    w.manager.events.emit(createEvent(type, {}, id));
  };
  const attackMaya = () => ({ ...choose("attack_citizen"), targetCitizenId: "maya" });

  it.each(["CitizenDied", "CitizenBodyDied"] as const)("lapses an invitation on %s", (type) => {
    const w = world();
    communities(w);
    w.add("citizen_maya", "Maya");
    inviteByChoice(w.store, "citizen_atlas", "citizen_maya");
    expect(standingInvitations(w.store, "citizen_maya")).toHaveLength(1);
    dies(w, "citizen_atlas", type);
    expect(standingInvitations(w.store, "citizen_maya")).toEqual([]);
  });

  it("drops an attack held while the attacker was busy if the target died since", async () => {
    const w = world();
    communities(w);
    w.add("citizen_maya", "Maya");
    w.atlas.busy = true;
    w.atlas.pendingLlm = attackMaya();
    dies(w, "citizen_maya", "CitizenBodyDied");
    w.atlas.busy = false;
    await w.tick();
    expect(actions()).toEqual([]);
    expect(w.displaced()).toHaveLength(1);
  });

  it("drops an attack whose target died while the model was still answering", async () => {
    let answer: (decision: HighLevelDecision) => void = () => {};
    const w = world(
      { LLM_COOLDOWN_MS: "0" },
      "fake-model",
      () => new Promise<HighLevelDecision>((resolve) => (answer = resolve)),
    );
    communities(w);
    w.add("citizen_maya", "Maya");
    w.atlas.lastLlmAt = 0;
    await w.manager["tickCitizen"](w.atlas, w.store.getSettlement(), []);
    await vi.waitFor(() => expect(w.prompts).toHaveLength(1));
    dies(w, "citizen_maya", "CitizenBodyDied");
    answer(attackMaya());
    await vi.waitFor(() => expect(w.manager.pendingOps()).toBe(0));
    w.atlas.lastLlmAt = Date.now() + 60_000;
    await w.tick();
    expect(actions()).toEqual([]);
  });

  it("keeps an attack decided after the target's respawn", async () => {
    const w = world();
    communities(w);
    w.add("citizen_maya", "Maya");
    dies(w, "citizen_maya", "CitizenBodyDied");
    w.atlas.pendingLlm = attackMaya();
    await w.tick();
    expect(actions()).toEqual(["attackCitizen"]);
  });

  it("leaves a heuristic-only citizen to the planner as before", async () => {
    const w = world({}, "heuristic");
    await w.tick();
    expect(actions()).toEqual(["mineBlock"]);
  });
});

describe("ongoing activities stand, one-off goals end", () => {
  const ticks = async (w: ReturnType<typeof world>, n: number) => {
    for (let i = 0; i < n; i++) await w.tick();
  };

  it.each(["gather_wood", "gather_food", "mine_stone", "explore"] as const)(
    "%s goes on after a successful step, until it fails",
    async (goal) => {
      const w = world();
      w.atlas.pendingLlm = choose(goal);
      await ticks(w, 5);
      expect(executed).toHaveLength(5);
      nextResult = () => fail("SEARCH_EXHAUSTED", "nothing left", 0, true);
      await ticks(w, 3);
      expect(executed).toHaveLength(6);
    },
  );

  it.each(["craft_tools", "deposit"] as const)("%s ends once done", async (goal) => {
    const w = world();
    w.atlas.pendingLlm = choose(goal);
    await ticks(w, 3);
    expect(executed).toHaveLength(1);
  });

  it.each(["build_shelter", "contribute_to_project"] as const)(
    "%s goes on until the build says it is complete",
    async (goal) => {
      const w = world();
      w.atlas.pendingLlm = choose(goal);
      await ticks(w, 5);
      nextResult = () => ok({ complete: true }, 0);
      await ticks(w, 3);
      expect(executed).toHaveLength(6);
    },
  );

  it("defend keeps swinging while the hostile is there, and ends when it has gone", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("defend");
    w.see({ nearby: [zombie(5)] });
    await ticks(w, 3);
    expect(actions()).toEqual(["attack", "attack", "attack"]);
    w.see({});
    await ticks(w, 3);
    expect(actions()).toEqual(["attack", "attack", "attack", "attack"]);
  });

  it("keeps a build while each step brings supplies, and drops it when they stop coming", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("build_shelter");
    nextResult = () => ok({ complete: false, obtained: "oak_door", gained: true }, 0);
    await ticks(w, 6);
    expect(executed).toHaveLength(6);
    nextResult = () => ok({ complete: false, obtained: "oak_door", gained: false }, 0);
    await ticks(w, 6);
    expect(executed).toHaveLength(9);
    expect(w.displaced().map((event) => event.payload.action)).toEqual(["drop"]);
  });

  it.each([
    ["partial result", () => ok({ complete: false }, 0)],
    ["nothing placed", () => ok({ placedThisCall: 0 }, 0)],
    ["cancelled attempt", () => fail("CANCELLED", "stopped", 0, true)],
  ])("drops a choice that keeps making no progress (%s)", async (_name, result) => {
    const w = world();
    w.atlas.pendingLlm = choose("build_shelter");
    nextResult = result;
    await ticks(w, 6);
    expect(executed).toHaveLength(3);
    expect(w.displaced().map((event) => event.payload.action)).toEqual(["drop"]);
  });

  it("drops a choice that damage keeps interrupting", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("gather_wood");
    w.bot.health = 10;
    nextResult = (ctx) =>
      new Promise((resolve) => {
        ctx.signal!.addEventListener("abort", () => resolve(fail("CANCELLED", "hurt", 0, true)));
        w.bot.health -= 1;
      });
    await ticks(w, 5);
    expect(executed).toHaveLength(3);
    expect(w.displaced().at(-1)!.payload).toMatchObject({ goal: "gather_wood", action: "drop" });
    expect(w.atlas.lastOutcome?.promptReceipts?.lastChosenActionOutcome).toMatchObject({
      success: false,
      stopped: "damage interrupted it 3 times",
    });
  });
});

describe("the step that finishes the work", () => {
  const receipt = (w: ReturnType<typeof world>) =>
    w.atlas.lastOutcome?.promptReceipts?.lastChosenActionOutcome;
  const ticks = async (w: ReturnType<typeof world>, count: number) => {
    for (let i = 0; i < count; i++) await w.tick();
  };
  /** The result arrives together with damage that the threat watch reports. */
  const hurtDuring = (w: ReturnType<typeof world>, result: () => ActionResult) => {
    w.bot.health = 10;
    nextResult = (ctx) =>
      new Promise((resolve) => {
        ctx.signal!.addEventListener("abort", () => resolve(result()));
        w.bot.health -= 1;
      });
  };

  it.each([
    ["build_shelter", { complete: true, persisted: true }],
    ["craft_tools", { item: "wooden_pickaxe" }],
  ] as const)("%s is told as completed when the third damage lands on it", async (goal, data) => {
    const w = world();
    w.atlas.pendingLlm = choose(goal);
    hurtDuring(w, () => fail("CANCELLED", "hurt", 0, true));
    await ticks(w, 2);
    hurtDuring(w, () => ok(data, 0));
    await ticks(w, 1);
    expect(executed).toHaveLength(3);
    expect(receipt(w)).toMatchObject({ task: executed[0]!.task, success: true });
    expect(receipt(w)?.stopped).toBeUndefined();
    expect(receipt(w)?.unfinished).toBeUndefined();
    expect(w.atlas.chosen).toBeUndefined();
    expect(w.displaced().map((event) => event.payload.action)).not.toContain("drop");
  });

  it("still stops a build that the third damage leaves unfinished", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("build_shelter");
    hurtDuring(w, () => ok({ placedThisCall: 1 }, 0));
    await ticks(w, 3);
    expect(receipt(w)).toMatchObject({ stopped: "damage interrupted it 3 times" });
    expect(w.atlas.chosen).toBeUndefined();
  });

  it("ends a build that is complete although this step placed nothing", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("build_shelter");
    nextResult = () => ok({ placedThisCall: 0 }, 0);
    await ticks(w, 2);
    nextResult = () => ok({ complete: true, placedThisCall: 0 }, 0);
    await ticks(w, 1);
    expect(receipt(w)?.success).toBe(true);
    expect(receipt(w)?.stopped).toBeUndefined();
    expect(w.atlas.chosen).toBeUndefined();
  });
});

describe("what never counts as the citizen's choice", () => {
  it("a heuristic fallback answer", async () => {
    const heuristic = new HeuristicProvider();
    const w = world({ LLM_COOLDOWN_MS: "0" }, "openai-responses+fallback:heuristic", (prompt) =>
      heuristic.decide(prompt),
    );
    w.atlas.lastLlmAt = 0;
    await w.tick();
    await w.tick();
    expect(w.prompts.length).toBeGreaterThan(0);
    expect(w.atlas.pendingLlm).toBeUndefined();
    expect(actions()).toEqual([]);
  });

  it("a choice made before death", async () => {
    const w = world();
    w.atlas.pendingLlm = choose("gather_wood");
    await w.tick();
    w.manager["handleBodyDied"](createEvent("CitizenBodyDied", {}, "citizen_atlas"));
    await w.tick();
    expect(actions()).toEqual(["mineBlock"]);
  });

  it("a reply that arrives after death", async () => {
    let answer!: (decision: HighLevelDecision) => void;
    const w = world(
      { LLM_COOLDOWN_MS: "0" },
      "fake-model",
      () => new Promise((resolve) => (answer = resolve)),
    );
    w.atlas.lastLlmAt = 0;
    await w.manager["tickCitizen"](w.atlas, w.store.getSettlement(), []);
    await vi.waitFor(() => expect(w.prompts).toHaveLength(1));
    w.manager["handleBodyDied"](createEvent("CitizenBodyDied", {}, "citizen_atlas"));
    answer(choose("gather_wood"));
    await vi.waitFor(() => expect(w.manager.pendingOps()).toBe(0));
    expect(w.atlas.pendingLlm).toBeUndefined();
    expect(actions()).toEqual([]);
  });
});

describe("software does not speak or judge for a model citizen", () => {
  const jointWork = async (w: ReturnType<typeof world>) => {
    const other = w.add("citizen_maya", "Maya");
    other.busy = true;
    other.lastPlan = { task: "gather_wood" } as PlannedTask;
    w.atlas.lastPlan = { task: "gather_wood", goal: "gather_wood" } as PlannedTask;
    w.atlas.body.nearbyPlayers = () => [{ username: "Maya", distance: 2 }] as never;
    vi.spyOn(Math, "random").mockReturnValue(0);
    w.manager["maybeSocial"](w.atlas, true);
    vi.restoreAllMocks();
    return w.store.listRelationships(w.atlas.record.id);
  };

  it("no canned chat or trust change for model citizens", async () => {
    const w = world();
    expect(await jointWork(w)).toEqual([]);
    expect(w.chat).not.toHaveBeenCalled();
  });

  it("no canned chat or trust change once there are communities", async () => {
    const w = world({ LLM_ENABLED: "false" }, "heuristic");
    w.store.upsertCommunity("north", "North", {
      actor: "orchestrator-config",
      reason: "test setup",
    });
    expect(await jointWork(w)).toEqual([]);
    expect(w.chat).not.toHaveBeenCalled();
  });

  it("keeps it for heuristic-only citizens without communities", async () => {
    const w = world({ LLM_ENABLED: "false" }, "heuristic");
    expect(await jointWork(w)).not.toEqual([]);
    expect(w.chat).toHaveBeenCalled();
  });

  it("does not tell a model citizen it has an occupation", async () => {
    const w = world({ LLM_COOLDOWN_MS: "0" });
    w.atlas.lastLlmAt = 0;
    await w.tick();
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]!.occupation).toBeUndefined();
  });
});

describe("planner for a model-driven citizen", () => {
  const input = (over: Partial<PlannerInput> = {}): PlannerInput => ({
    citizenId: "citizen_atlas",
    observation: observation(),
    settlement: new CivilizationStore(":memory:").getSettlement(),
    assignedNeeds: ["NEED_WOOD"],
    modelDriven: true,
    ...over,
  });
  const wood = { llmGoal: "gather_wood", llmReason: "I want wood" };

  it("lets a fresh choice win over a repeated-failure backoff and a corrective", () => {
    const planned = planCitizen(
      input({
        ...wood,
        lastOutcome: {
          task: "gather_wood",
          action: "mineBlock",
          success: false,
          code: "INVENTORY_FULL",
          streak: 5,
        },
      }),
    );
    expect(planned).toMatchObject({ action: "mineBlock", source: "llm" });
  });

  it("keeps only the emergency reflexes, each marked as a displacement", () => {
    const emergencies: Array<[Partial<BodyObservation>, string]> = [
      [{ health: 5, nearby: [zombie(9)] }, "flee"],
      [{ food: 6, inventory: [{ name: "bread", count: 1 }] }, "eatFood"],
      [{ nearby: [zombie(6)] }, "flee"],
    ];
    for (const [over, action] of emergencies) {
      const planned = planCitizen(input({ ...wood, observation: observation(over) }));
      expect(planned).toMatchObject({ action, source: "reflex" });
      expect(planned.modelProvenance).toMatchObject({
        kind: "overridden_safety",
        goal: "gather_wood",
      });
    }
  });

  it("does not replace a choice for hunger without food, night, or a distant hostile", () => {
    for (const over of [{ food: 7 }, { isNight: true, nearby: [zombie(9)] }, { health: 3 }]) {
      expect(planCitizen(input({ ...wood, observation: observation(over) })).source).toBe("llm");
    }
  });

  it("lets a citizen that chose to fight stand its ground", () => {
    const planned = planCitizen(
      input({
        llmGoal: "defend",
        llmReason: "fight",
        observation: observation({ nearby: [zombie(3)] }),
      }),
    );
    expect(planned).toMatchObject({ action: "attack", source: "llm" });
  });
});
