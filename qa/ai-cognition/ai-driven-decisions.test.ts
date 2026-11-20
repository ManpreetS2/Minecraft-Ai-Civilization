import { describe, expect, it, vi } from "vitest";
import { composeV1DemoRoster, createEvent } from "@civ/shared";
import { resolveModelGoalForPlanner } from "@civ/agent-core";
import { createV1OfflineDemo } from "../../apps/orchestrator/src/v1-offline-demo.js";

function composition(mode: "one_citizen" | "two_v_two") {
  const result = composeV1DemoRoster({ mode, executionKind: "offline_simulation" });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.composition;
}

describe("AI-driven citizen decisions and model goal steering", () => {
  it("Scenario A: Hungry citizen with available food safely prioritizes survival over model choice", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;

      // Seed critical hunger (6) and carried edible food (2 berries)
      fixture.bot.food = 6;
      fixture.addItem("sweet_berries", 2);

      // Model proposes a non-survival goal
      citizen.pendingLlm = {
        goal: "gather_wood",
        priority: 0.8,
        reason: "Chop trees for timber",
      };

      // Step tick: consumes pendingLlm, evaluates planner reflex rules
      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      // Assertions: Safety reflex overrides model choice
      expect(citizen.lastPlan).toBeDefined();
      expect(citizen.lastPlan!.action).toBe("eatFood");
      expect(citizen.lastPlan!.source).toBe("reflex");
      expect(citizen.lastPlan!.reason).toMatch(/Hunger is low and food is in inventory/i);

      // Physical evidence of execution in the offline world fixture
      expect(fixture.bot.food).toBeGreaterThan(6);
      expect(fixture.count("sweet_berries")).toBe(1);
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Scenario B: Fed citizen without shelter routes supported model goals to planner and rejects unsupported goals", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      let currentGoal = "build_shelter";
      let currentReason = "Prepare starter shelter before night";
      demo.args.script = () => ({ goal: currentGoal, reason: currentReason });

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20; // Well-fed, no hunger reflex

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // --- B1: Supported shelter goal ---
      await step(true);  // Tick 1: triggers cognition -> returns build_shelter
      await step(false); // Tick 2: dispatches plan -> buildShelter
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("buildShelter");
      expect(citizen.lastPlan!.goal).toBe("build_shelter");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "build_shelter",
      });

      // --- B2: Supported resource gathering goal ---
      currentGoal = "gather_wood";
      currentReason = "Harvest logs for the settlement";
      await step(true);  // Tick 3: triggers cognition -> returns gather_wood
      await step(false); // Tick 4: dispatches plan -> mineBlock
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("mineBlock");
      expect(citizen.lastPlan!.goal).toBe("gather_wood");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "gather_wood",
      });

      // --- B3: Valid cognition goal that is deferred in executor ---
      // Reset lastOutcome so prior failed attempts do not trigger failure backoff
      citizen.lastOutcome = undefined;
      currentGoal = "rest";
      currentReason = "Take a break";
      await step(true);  // Tick 5: triggers cognition -> returns rest
      await step(false); // Tick 6: dispatches plan -> deferCapability
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("deferCapability");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "rest",
      });
      expect(citizen.lastOutcome).toMatchObject({
        code: "UNSUPPORTED_ACTION",
      });

      // --- B4: Unmapped / non-cognition goal fails closed at planner boundary ---
      const unmapped = resolveModelGoalForPlanner("teleport_to_base");
      expect(unmapped.unsupported).toBe(true);
      expect(unmapped.action).toBe("deferCapability");
      expect(unmapped.task).toBe("unsupported_goal");
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Scenario C: Model initiates construction, but active construction project preempts subsequent model choices", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      let currentGoal = "contribute_to_project";
      demo.args.script = () => ({ goal: currentGoal, reason: "Start building the workshop" });

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // --- C1: Model initiates contribute_to_project ---
      await step(true);  // Tick 1: query cognition -> returns contribute_to_project
      await step(false); // Tick 2: dispatch plan -> buildStructure
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("buildStructure");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "contribute_to_project",
      });

      // Construction project was registered; missing materials transition to PROCURING
      expect(citizen.lastOutcome).toMatchObject({
        task: "build_structure",
        action: "buildStructure",
        code: "ITEM_NOT_FOUND",
      });

      // --- C2: Project is active, model changes mind to gather_wood ---
      fixture.addItem("oak_planks", 10);
      currentGoal = "gather_wood";
      demo.args.script = () => ({ goal: "gather_wood", reason: "I want to chop trees instead" });

      await step(true);  // Tick 3: query cognition
      await step(false); // Tick 4: dispatch plan

      // Notice: plannedTaskForConstructionProject at planner.ts:257 took precedence!
      expect(citizen.lastPlan!.source).toBe("planner");
      expect(["obtainItem", "buildStructure"]).toContain(citizen.lastPlan!.action);
      // Model provenance is undefined because resolveModelProposal was preempted
      expect(citizen.lastPlan!.modelProvenance).toBeUndefined();
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Scenario D: Citizen unable to complete goal lacks structured error feedback in prompt, but planner backoff intervenes", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      let currentGoal = "gather_wood";
      demo.args.script = () => ({ goal: currentGoal, reason: "Chop trees" });

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // Cycle 1: Model asks for gather_wood, fails because no trees exist in fixture
      await step(true);  // query cognition
      await step(false); // dispatch plan -> executes mineBlock -> fails
      expect(citizen.lastPlan!.action).toBe("mineBlock");
      expect(citizen.lastOutcome).toMatchObject({
        action: "mineBlock",
        code: "BLOCK_NOT_FOUND",
        success: false,
      });

      // D1: Verify delivered prompt lacks structured lastOutcome / error fields
      expect(demo.openai.calls.length).toBeGreaterThan(0);
      const firstCallBody = demo.openai.calls[0]!.body;
      expect(firstCallBody).not.toContain("BLOCK_NOT_FOUND");
      expect(firstCallBody).not.toContain("lastOutcome");

      // D2: Streak >= 3 triggers failure backoff in planner
      await step(true);
      expect(citizen.lastOutcome!.streak).toBeGreaterThanOrEqual(3);

      // On dispatch with streak >= 3, shouldBackoffModelProposal triggers fallback
      await step(false);
      expect(citizen.lastPlan!.action).toBe("observeNearby");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "backoff_fallback",
        goal: "gather_wood",
      });

      // D3: Model changes choice to explore
      currentGoal = "explore";
      await step(true);
      await step(false);
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("observeNearby");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "explore",
      });
    } finally {
      await demo.close();
    }
  }, 20_000);

  it("Scenario E: Four citizens execute distinct model-chosen goals while preserving private memory, community scope and authorization", async () => {
    const demo = createV1OfflineDemo(composition("two_v_two"));
    try {
      const { manager, bodies, store, registry } = demo;

      // Assign distinct model choices per citizen identity
      const goals: Record<string, { goal: string; reason: string }> = {
        "gpt-a": { goal: "gather_wood", reason: "Harvest timber for North community" },
        "gpt-b": { goal: "mine_stone", reason: "Quarry stone for North community" },
        "claude-a": { goal: "explore", reason: "Scout territory for South community" },
        "claude-b": { goal: "craft_tools", reason: "Craft equipment for South community" },
      };

      demo.args.script = (id) => goals[id] ?? { goal: "explore", reason: "Default explore" };

      await manager.start(undefined, { deferTicks: true });

      // Set all citizens to healthy and fed
      for (const { fixture } of bodies.values()) {
        fixture.bot.food = 20;
      }

      // Add private memories for each citizen with authentic backing events
      for (const citizen of manager.list()) {
        const secret = `PRIVATE-SECRET-${citizen.record.id}`;
        const event = createEvent("TaskCompleted", { summary: secret, visibility: { class: "actor_private" } }, citizen.record.id);
        manager.events.emit(event);
        store.addMemory(
          {
            id: `mem-${citizen.record.id}`,
            citizenId: citizen.record.id,
            kind: "episodic",
            content: secret,
            importance: 1,
            createdAt: new Date().toISOString(),
          },
          { sourceEventId: event.id },
        );
      }

      // Emit community-scoped broadcasts
      manager.events.emit(
        createEvent(
          "ConversationOccurred",
          {
            message: "NORTH-CONFIDENTIAL-STRATEGY",
            speakerId: "gpt-a",
            visibility: { class: "settlement_public", audience: { scope: "community", communityId: "north" } },
          },
          "gpt-a",
        ),
      );

      manager.events.emit(
        createEvent(
          "ConversationOccurred",
          {
            message: "SOUTH-CONFIDENTIAL-STRATEGY",
            speakerId: "claude-a",
            visibility: { class: "settlement_public", audience: { scope: "community", communityId: "south" } },
          },
          "claude-a",
        ),
      );

      const step = async (triggerCognition = false) => {
        if (triggerCognition) {
          for (const c of manager.list()) c.lastLlmAt = 0;
        } else {
          for (const c of manager.list()) c.lastLlmAt = Date.now();
        }
        await manager["tick"]();
        await vi.waitFor(() => expect(manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // Step 1: Query cognition for all 4 citizens
      await step(true);
      // Step 2: Consume decisions and dispatch plans (do not trigger new requests)
      await step(false);

      const citizens = manager.list();

      // Verify each citizen's planned task matches their distinct model-chosen goal
      const gptA = citizens.find((c) => c.record.id === "gpt-a")!;
      expect(gptA.lastPlan!.source).toBe("llm");
      expect(gptA.lastPlan!.action).toBe("mineBlock");
      expect(gptA.lastPlan!.modelProvenance).toMatchObject({ kind: "accepted", goal: "gather_wood" });

      const gptB = citizens.find((c) => c.record.id === "gpt-b")!;
      expect(gptB.lastPlan!.source).toBe("llm");
      expect(gptB.lastPlan!.action).toBe("mineBlock");
      expect(gptB.lastPlan!.modelProvenance).toMatchObject({ kind: "accepted", goal: "mine_stone" });

      const claudeA = citizens.find((c) => c.record.id === "claude-a")!;
      expect(claudeA.lastPlan!.source).toBe("llm");
      expect(claudeA.lastPlan!.action).toBe("observeNearby");
      expect(claudeA.lastPlan!.modelProvenance).toMatchObject({ kind: "accepted", goal: "explore" });

      const claudeB = citizens.find((c) => c.record.id === "claude-b")!;
      expect(claudeB.lastPlan!.source).toBe("llm");
      expect(claudeB.lastPlan!.action).toBe("craftItem");
      expect(claudeB.lastPlan!.modelProvenance).toMatchObject({ kind: "accepted", goal: "craft_tools" });

      // Verify prompt isolation for memory and community audience
      for (const assignment of demo.assignments) {
        const id = assignment.citizenId;
        const promptJson = JSON.stringify(
          demo.claude.get(id)?.calls ??
            demo.openai.calls.filter((call) => call.apiKey === `synthetic-${assignment.credential.env}`),
        );

        // Private memory isolation: only this citizen's secret is in their prompt
        expect(promptJson).toContain(`PRIVATE-SECRET-${id}`);
        for (const otherId of ["gpt-a", "gpt-b", "claude-a", "claude-b"]) {
          if (otherId !== id) {
            expect(promptJson).not.toContain(`PRIVATE-SECRET-${otherId}`);
          }
        }

        // Community boundary isolation:
        const community = store.getCommunityDirectory().communityOf(id);
        if (community === "north") {
          expect(promptJson).toContain("NORTH-CONFIDENTIAL-STRATEGY");
          expect(promptJson).not.toContain("SOUTH-CONFIDENTIAL-STRATEGY");
        } else {
          expect(promptJson).toContain("SOUTH-CONFIDENTIAL-STRATEGY");
          expect(promptJson).not.toContain("NORTH-CONFIDENTIAL-STRATEGY");
        }
      }

      // Authorization accounting: Exactly 4 requests recorded against gate
      expect(registry.ownerGate!.snapshot.requestsTaken).toBe(4);
    } finally {
      await demo.close();
    }
  }, 30_000);
});
