import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { communityPhysicalState } from "@civ/agent-core";
import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "@civ/cognition/routing";
import { composeV1DemoRoster, createEvent } from "@civ/shared";
import { createV1OfflineDemo } from "./v1-offline-demo.js";

function composition(mode: "one_citizen" | "one_v_one" | "two_v_two") {
  const result = composeV1DemoRoster({ mode, executionKind: "offline_simulation" });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.composition;
}

describe("V1 offline runtime", () => {
  it("runs four independent work units through the scheduler and preserves local stop, reconnect and durable global stop", async () => {
    const demo = createV1OfflineDemo(composition("two_v_two"));
    const { manager, registry, bodies, args } = demo;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let releaseShutdown!: () => void;
    const shutdownHold = new Promise<void>((resolve) => { releaseShutdown = resolve; });
    const approached = new Set<string>();
    const requested = new Set<string>();
    const gate = registry.ownerGate!;
    const callsFor = (id: string) => registry.accounting().citizens[id]!.requests;
    const step = async () => {
      for (const citizen of manager.list()) citizen.lastLlmAt = 0;
      await manager["tick"]();
    };
    const drain = () => vi.waitFor(() => expect(manager.pendingOps()).toBe(0), { timeout: 4_000 });
    try {
      for (const [id, { fixture }] of bodies) {
        const approach = fixture.nav.navigateToInteractWithBlock;
        fixture.nav.navigateToInteractWithBlock = async (...params) => {
          approached.add(id);
          await hold;
          return approach(...params);
        };
      }
      args.script = (id) => {
        requested.add(id);
        return { after: hold, goal: "observe" };
      };
      await manager.start(undefined, { deferTicks: true });
      const citizens = manager.list();
      expect(new Set(citizens.map((citizen) => citizen.body)).size).toBe(4);
      expect(new Set(citizens.map((citizen) => citizen.body.getBot())).size).toBe(4);
      expect(new Set(citizens.map((citizen) => citizen.body.inventory())).size).toBe(4);
      for (const { record } of citizens) {
        const content = `PRIVATE-${record.id}`;
        const event = createEvent("TaskCompleted", { summary: content, visibility: { class: "actor_private" } }, record.id);
        manager.events.emit(event);
        demo.store.addMemory({ id: content, citizenId: record.id, kind: "episodic", content, importance: 1, createdAt: new Date().toISOString() }, { sourceEventId: event.id });
      }
      manager.events.emit(createEvent("ConversationOccurred", {
        message: "NORTH-ONLY-PLAN", speakerId: "gpt-a",
        visibility: { class: "settlement_public", audience: { scope: "community", communityId: "north" } },
      }, "gpt-a"));

      await step();
      await vi.waitFor(() => {
        expect(approached.size).toBe(4);
        expect(requested.size).toBe(4);
      });
      expect(citizens.every((citizen) => citizen.actionLive && citizen.llmBusy)).toBe(true);
      expect(gate.snapshot.requestsTaken).toBe(4);
      for (const assignment of demo.assignments) {
        const id = assignment.citizenId;
        const prompt = JSON.stringify(demo.claude.get(id)?.calls ?? demo.openai.calls.filter((call) => call.apiKey === `synthetic-${assignment.credential.env}`));
        for (const other of bodies.keys()) expect(prompt.includes(`PRIVATE-${other}`)).toBe(other === id);
        expect(prompt.includes("NORTH-ONLY-PLAN")).toBe(assignment.family === "gpt");
      }

      expect(manager.stopCitizen("gpt-a").ok).toBe(true);
      expect(gate.signal.aborted).toBe(false);
      release();
      await drain();
      expect(bodies.get("gpt-a")!.fixture.totalItems()).toBe(0);
      expect(bodies.get("gpt-a")!.fixture.stats.digs).toEqual([]);
      expect(demo.world.blocks.get("3,64,3")).toBe("sweet_berry_bush");
      for (const id of ["gpt-b", "claude-a", "claude-b"]) expect(bodies.get(id)!.fixture.count("sweet_berries")).toBeGreaterThan(0);

      const reconnecting = citizens.find((citizen) => citizen.record.id === "gpt-b")!;
      const session = registry.providerFor("gpt-b").sessionId;
      const sends = callsFor("gpt-b");
      const peerSends = callsFor("claude-a");
      await reconnecting.body.disconnect();
      await step();
      await drain();
      expect(callsFor("gpt-b")).toBe(sends);
      expect(callsFor("claude-a")).toBeGreaterThan(peerSends);

      await reconnecting.body.connect();
      await step();
      await drain();
      expect(callsFor("gpt-b")).toBeGreaterThan(sends);
      expect(registry.providerFor("gpt-b").sessionId).toBe(session);
      expect(bodies.get("gpt-b")!.fixture.bot.food).toBeGreaterThan(6);
      expect(callsFor("gpt-a")).toBe(1);

      for (const { fixture } of bodies.values()) fixture.bot.food = 20;
      for (let turn = 0; turn < 8; turn++) {
        await step();
        await drain();
      }
      const sendsOnWire = demo.openai.calls.length + [...demo.claude.values()].reduce((total, transport) => total + transport.calls.length, 0);
      expect(sendsOnWire).toBe(args.simulatedApproval!.maxRequests);
      expect(gate.snapshot.requestsTaken).toBe(sendsOnWire);
      const shutdownApproaches = new Set<string>();
      for (const [id, { fixture }] of bodies) {
        if (id === "gpt-a") continue;
        const cell = fixture.bot.entity.position.floored().offset(2, 0, 0);
        demo.world.blocks.set(`${cell.x},${cell.y},${cell.z}`, "sweet_berry_bush");
        // Force a fresh food task under the existing authorized run.
        fixture.bot.food = 6;
        const berryType = fixture.bot.registry.itemsByName.sweet_berries!.id;
        fixture.removeItem(berryType, fixture.count("sweet_berries"));
        const approach = fixture.nav.navigateToInteractWithBlock;
        fixture.nav.navigateToInteractWithBlock = async (...params) => {
          shutdownApproaches.add(id);
          await shutdownHold;
          return approach(...params);
        };
      }
      const beforeShutdown = new Map(demo.world.blocks);
      for (let turn = 0; turn < 2 && shutdownApproaches.size < 3; turn++) await step();
      await vi.waitFor(() => expect(shutdownApproaches.size).toBe(3));
      const stopping = manager.stop();
      releaseShutdown();
      await stopping;
      expect(demo.world.blocks).toEqual(beforeShutdown);
      expect(gate.snapshot).toMatchObject({ revokedFor: "manager-stop", revocationPersisted: true });
      expect(args.sessionStore.loadEnvelope?.()?.revocation).toMatchObject({ runId: args.config.SIM_RUN_ID, reason: "manager-stop" });
      const reloaded = PaidRequestGate.fromApproval(args.simulatedApproval, {
        env: { [PAID_RUN_APPROVAL_ENV]: args.config.SIM_RUN_ID }, store: args.sessionStore,
        expectedRunId: args.config.SIM_RUN_ID,
      });
      expect(reloaded.signal.aborted).toBe(true);
      expect(manager.lastShutdownDrain()?.fullyDrained).toBe(true);
    } finally {
      release();
      releaseShutdown();
      await demo.close();
    }
  }, 30_000);

  it("recovers from exhausted food search without attempting an unsupported hunt", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");
      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      const cow = { id: 42, name: "cow", type: "mob", hostile: false,
        position: fixture.bot.entity.position.offset(1, 0, 0), distance: 1 };
      fixture.bot.entities[42] = cow;
      const observe = citizen.body.observe.bind(citizen.body);
      const attack = vi.fn();
      Object.assign(fixture.bot, { attack });
      Object.assign(citizen.body, {
        nearbyEntities: () => [cow],
        observe: () => ({ ...observe(), nearby: [cow] }),
      });
      const step = async () => {
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5_000 });
        expect(citizen.lastPlan?.action).not.toBe("huntAnimal");
        expect(attack).not.toHaveBeenCalled();
      };
      expect(fixture.totalItems()).toBe(0);
      for (let attempt = 0; attempt < 3; attempt++) await step();
      expect(citizen.lastOutcome).toMatchObject({ code: "FOOD_NOT_FOUND", streak: 3 });
      await step();
      expect(citizen.lastPlan?.action).toBe("observeNearby");
      await citizen.body.disconnect();
      await step();
      await citizen.body.connect();
      demo.world.blocks.set("3,64,3", "sweet_berry_bush");
      await step();
      expect(fixture.count("sweet_berries")).toBe(2);
      await step();
      expect(fixture.count("sweet_berries")).toBe(1);
      expect(fixture.bot.food).toBeGreaterThan(6);
      expect(fixture.bot.entities[42]).toBe(cow);
    } finally {
      await demo.close();
    }
  }, 15_000);

  it.each(["one_citizen", "one_v_one", "two_v_two"] as const)(
    "%s hunts an observed animal, cooks its recovered drop and eats the cooked food",
    async (mode) => {
      const demo = createV1OfflineDemo(composition(mode));
      try {
        demo.world.blocks.delete("3,64,3");
        await demo.manager.start(undefined, { deferTicks: true });
        const citizen = demo.manager.list()[0]!;
        const { fixture } = demo.bodies.get(citizen.record.id)!;
        const step = async () => {
          await demo.manager["tick"]();
          await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5_000 });
        };
        for (let attempt = 0; attempt < 3; attempt++) await step();
        expect(citizen.lastOutcome).toMatchObject({ code: "FOOD_NOT_FOUND", streak: 3 });
        expect(fixture.totalItems()).toBe(0);

        const position = fixture.bot.entity.position.offset(1, 0, 0);
        const cow = { id: 42, name: "cow", type: "mob", hostile: false, position, distance: 1 };
        fixture.bot.entities[42] = cow;
        const observe = citizen.body.observe.bind(citizen.body);
        const nearby = () => fixture.bot.entities[42] ? [cow] : [];
        Object.assign(citizen.body, {
          nearbyEntities: nearby,
          collectHuntDrop: fixture.collectHuntDrop,
          observe: () => ({ ...observe(), nearby: nearby() }),
          trackEntity: () => undefined,
          clearTrackedEntity: () => undefined,
        });
        const attack = vi.fn((target: { id: number }) => {
          expect(target.id).toBe(cow.id);
          delete fixture.bot.entities[cow.id];
          fixture.spawnDrop("beef", 2, position);
          fixture.spawnDrop("bread", 1, position);
          fixture.spawnDrop("beef", 1, position, cow.id);
        });
        Object.assign(fixture.bot, { attack });
        await step();
        expect(citizen.lastPlan?.action).toBe("huntAnimal");
        expect(attack).toHaveBeenCalledOnce();
        expect(fixture.count("beef")).toBe(1);
        expect(fixture.stats.pickups).toEqual(["beef"]);
        expect(fixture.dropped.map(({ item }) => item)).toEqual([
          { name: "beef", count: 2 }, { name: "bread", count: 1 },
        ]);

        for (const drop of fixture.dropped) drop.position.x += 50;

        // This phase models fuel and a reachable furnace already available after the hunt.
        fixture.addItem("coal", 1);
        fixture.bot.food = 10;
        demo.world.blocks.set("3,64,3", "furnace");
        let input = 0;
        let fueled = false;
        const openFurnace = vi.fn(async () => ({
          putInput: async (type: number, _metadata: unknown, count: number) => {
            if (!fixture.removeItem(type, count)) throw new Error("No observed raw input");
            input = count;
          },
          putFuel: async (type: number, _metadata: unknown, count: number) => {
            if (!fixture.removeItem(type, count)) throw new Error("No observed fuel");
            fueled = true;
          },
          fuelItem: () => undefined,
          inputItem: () => undefined,
          outputItem: () => fueled && input > 0 ? { name: "cooked_beef", count: input } : undefined,
          takeOutput: async () => {
            if (!fueled || !input) throw new Error("No observed furnace output");
            fixture.addItem("cooked_beef", input);
            input = 0;
          },
          close: () => undefined,
        }));
        Object.assign(fixture.bot, { openFurnace, game: { dimension: "minecraft:overworld" } });
        await step();
        expect(openFurnace).not.toHaveBeenCalled();
        expect(fixture.count("beef")).toBe(1);
        const physical = communityPhysicalState(demo.store).forCitizen(citizen.record.id);
        expect(physical.registerAsset("furnace", "overworld", { x: 3, y: 64, z: 3 })).toBe(true);
        await step();
        expect(citizen.lastPlan?.action).toBe("smeltItem");
        expect(openFurnace).toHaveBeenCalledOnce();
        expect(fixture.count("beef")).toBe(0);
        expect(fixture.count("coal")).toBe(0);
        expect(fixture.count("cooked_beef")).toBe(1);

        fixture.bot.food = 6;
        await step();
        expect(citizen.lastPlan?.action).toBe("eatFood");
        expect(fixture.count("cooked_beef")).toBe(0);
        expect(fixture.bot.food).toBeGreaterThan(6);
      } finally {
        await demo.close();
      }
    },
    15_000,
  );

  it("reels an owned simulated bite into personal inventory without a chest", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    let particlesTimer: ReturnType<typeof setInterval> | undefined;
    try {
      demo.world.blocks.delete("3,64,3");
      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      const step = async () => {
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5_000 });
      };
      for (let attempt = 0; attempt < 3; attempt++) await step();
      expect(citizen.lastOutcome).toMatchObject({ code: "FOOD_NOT_FOUND", streak: 3 });

      // A rod and shore are observed in this follow-up phase. No storage is configured.
      fixture.addItem("fishing_rod", 1);
      demo.world.blocks.set("1,63,0", "water");
      const client = Object.assign(new EventEmitter(), { write: vi.fn() });
      const bobberPosition = fixture.bot.entity.position.offset(1, 0, 0);
      const bobberId = 72;
      Object.assign(fixture.bot.entity, { id: 71 });
      Object.assign(fixture.bot.registry, {
        entitiesByName: { fishing_bobber: { id: 156 } },
        particlesByName: { bubble: { id: 3 } },
        supportFeature: (name: string) => name === "updatedParticlesPacket",
      });
      let cast = false;
      const activateItem = vi.fn(() => {
        client.write("use_item", { hand: 0 });
        if (cast) {
          clearInterval(particlesTimer);
          delete fixture.bot.entities[bobberId];
          fixture.spawnDrop("cod", 1, fixture.bot.entity.position);
          fixture.pickupNearby();
          return;
        }
        cast = true;
        fixture.bot.entities[bobberId] = { id: bobberId, name: "fishing_bobber", ownerEntityId: 71, position: bobberPosition };
        queueMicrotask(() => {
          client.emit("spawn_entity", { type: 156, entityId: bobberId, objectData: 71 });
          particlesTimer = setInterval(() => client.emit("world_particles", {
            particle: { type: "bubble" }, amount: 6, x: bobberPosition.x, y: bobberPosition.y, z: bobberPosition.z,
          }), 25);
        });
      });
      Object.assign(fixture.bot, { _client: client, supportFeature: () => true, activateItem });
      await step();
      expect(citizen.lastPlan?.action).toBe("fishShore");
      expect(citizen.lastOutcome, JSON.stringify(citizen.lastOutcome)).toMatchObject({ success: true });
      expect(activateItem).toHaveBeenCalledTimes(2);
      expect(fixture.count("cod")).toBe(1);
      expect(fixture.stats.pickups).toContain("cod");
      expect(fixture.stats.windowOpens).toBe(0);
      expect(demo.store.getSettlement().storageContents ?? {}).toEqual({});
    } finally {
      clearInterval(particlesTimer);
      await demo.close();
    }
  }, 15_000);

  it("backs off when the empty body finds no food and leaves a foreign chest untouched", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");
      demo.world.blocks.set("3,64,3", "chest");
      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      const actions: string[] = [];
      for (let step = 0; step < 4; step++) {
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0));
        actions.push(citizen.lastPlan!.action);
      }
      expect(actions[0]).toBe("gatherFood");
      expect(actions.filter((action) => action === "gatherFood").length).toBeLessThan(actions.length);
      expect(fixture.totalItems()).toBe(0);
      expect(fixture.bot.food).toBe(6);
      expect(fixture.stats.windowOpens).toBe(0);
      expect(fixture.stats.activateBlockCalls).toBe(0);
      expect(demo.world.blocks.get("3,64,3")).toBe("chest");
    } finally {
      await demo.close();
    }
  });
});
