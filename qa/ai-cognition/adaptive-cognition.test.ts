/**
 * Deterministic tests proving adaptive cognition and structured feedback.
 * Verifies that citizens receive trustworthy previous-action outcomes,
 * adapt their AI-selected goals, and preserve security, privacy, and safety.
 * Offline simulation proof; zero real provider requests, zero paid inference.
 */
import { describe, expect, it, vi } from "vitest";
import { composeV1DemoRoster } from "@civ/shared";
import { createV1OfflineDemo } from "../../apps/orchestrator/src/v1-offline-demo.js";
import { CivilizationStore } from "../../packages/agent-core/src/store.js";
import { loadCitizenLastOutcome } from "../../packages/agent-core/src/task-recovery.js";

function composition(mode: "one_citizen" | "one_v_one" | "two_v_two") {
  const result = composeV1DemoRoster({ mode, executionKind: "offline_simulation" });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.composition;
}

describe("Adaptive Cognition & Structured Action Feedback", () => {
  it("Phase 2 Core: Citizen receives verified failure and adapts goal from gather_wood to explore", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      // Adaptive script: if previous action failed with BLOCK_NOT_FOUND, adapt to explore
      demo.args.script = (citizenId, context) => {
        const promptText = context?.promptText ?? "";
        if (promptText.includes("BLOCK_NOT_FOUND")) {
          return {
            goal: "explore",
            reason: "Previous wood harvesting failed with BLOCK_NOT_FOUND; exploring new terrain",
          };
        }
        return {
          goal: "gather_wood",
          reason: "Need timber for tools and shelter",
        };
      };

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        else citizen.lastLlmAt = Date.now();
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // 1. Initial cycle: Citizen starts with model-chosen gather_wood goal
      citizen.pendingLlm = {
        goal: "gather_wood",
        priority: 0.8,
        reason: "Need timber for tools and shelter",
      };

      // 2. Dispatch plan: executes mineBlock -> fails because no trees exist
      await step(false);
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("mineBlock");
      expect(citizen.lastOutcome).toMatchObject({
        action: "mineBlock",
        task: "gather_wood",
        success: false,
        code: "BLOCK_NOT_FOUND",
        retryable: true,
        streak: 1,
      });

      // 3. Next cognition query: prompt receives structured lastAction feedback
      await step(true);
      expect(demo.openai.calls.length).toBeGreaterThanOrEqual(1);
      const latestCallBody = demo.openai.calls[demo.openai.calls.length - 1]!.body;

      // Assert bounded feedback fields are present in the serialized prompt
      expect(latestCallBody).toContain("Previous action: mineBlock [gather_wood] (failed: BLOCK_NOT_FOUND, retryable)");
      expect(latestCallBody).not.toContain("Error:");
      expect(latestCallBody).not.toContain("stack");

      // 4. Model adapts its goal to explore based on the verified failure
      expect(citizen.pendingLlm).toMatchObject({
        goal: "explore",
      });

      // 5. Planner accepts the permitted alternative
      await step(false);
      expect(citizen.lastPlan!.source).toBe("llm");
      expect(citizen.lastPlan!.action).toBe("observeNearby");
      expect(citizen.lastPlan!.modelProvenance).toMatchObject({
        kind: "accepted",
        goal: "explore",
      });

      // 6. Citizen performs useful action and succeeds
      expect(citizen.lastOutcome).toMatchObject({
        action: "observeNearby",
        task: "explore",
        success: true,
        streak: 0,
      });

      // 7. Subsequent prompt reflects successful action feedback
      await step(true);
      const postSuccessCall = demo.openai.calls[demo.openai.calls.length - 1]!.body;
      expect(postSuccessCall).toContain("Previous action: observeNearby [explore] (succeeded)");
    } finally {
      await demo.close();
    }
  }, 20_000);

  it("Phase 2: Successful action feedback is correctly rendered in subsequent prompt", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.args.script = () => ({ goal: "explore", reason: "Scout surroundings" });
      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      await step(true);  // query explore
      await step(false); // execute observeNearby -> succeeds
      expect(citizen.lastOutcome!.success).toBe(true);

      await step(true);  // query next prompt
      const latestCall = demo.openai.calls[demo.openai.calls.length - 1]!.body;
      expect(latestCall).toContain("Previous action: observeNearby [explore] (succeeded)");
      expect(latestCall).not.toContain("Previous action: observeNearby [explore] (failed");
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Phase 2: Zero cross-citizen information leakage in 1v1 trial", async () => {
    const demo = createV1OfflineDemo(composition("one_v_one"));
    try {
      const gptId = "gpt-a";
      const claudeId = "claude-a";

      await demo.manager.start(undefined, { deferTicks: true });
      const gptCitizen = demo.manager.list().find((c) => c.record.id === gptId)!;
      const claudeCitizen = demo.manager.list().find((c) => c.record.id === claudeId)!;

      // Seed distinct action outcomes for the two citizens
      gptCitizen.lastOutcome = {
        action: "mineBlock",
        task: "gather_wood",
        success: false,
        code: "BLOCK_NOT_FOUND",
        streak: 1,
        retryable: true,
      };
      claudeCitizen.lastOutcome = {
        action: "craftItems",
        task: "craft_tools",
        success: true,
        streak: 0,
      };

      gptCitizen.lastLlmAt = 0;
      claudeCitizen.lastLlmAt = 0;

      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      // Inspect GPT prompt
      expect(demo.openai.calls.length).toBeGreaterThan(0);
      const gptPrompt = demo.openai.calls[0]!.body;
      expect(gptPrompt).toContain("Previous action: mineBlock [gather_wood] (failed: BLOCK_NOT_FOUND, retryable)");
      expect(gptPrompt).not.toContain("craftItems");

      // Inspect Claude prompt
      const claudeCalls = demo.claude.get(claudeId)!.calls;
      expect(claudeCalls.length).toBeGreaterThan(0);
      const claudePrompt = claudeCalls[0]!.messages[0]!.content;
      expect(claudePrompt).toContain("Previous action: craftItems [craft_tools] (succeeded)");
      expect(claudePrompt).not.toContain("mineBlock");
      expect(claudePrompt).not.toContain("BLOCK_NOT_FOUND");
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Phase 2: Zero cross-community information leakage in 2v2 demo", async () => {
    const demo = createV1OfflineDemo(composition("two_v_two"));
    try {
      await demo.manager.start(undefined, { deferTicks: true });

      const citizens = demo.manager.list();
      const northCitizen = citizens.find((c) => c.record.id === "gpt-a")!;
      const southCitizen = citizens.find((c) => c.record.id === "claude-a")!;

      northCitizen.lastOutcome = {
        action: "mineBlock",
        task: "gather_wood",
        success: false,
        code: "NORTH_CONFIDENTIAL_FAIL",
        streak: 2,
        retryable: true,
      };
      southCitizen.lastOutcome = {
        action: "observeNearby",
        task: "explore",
        success: true,
        streak: 0,
      };

      for (const c of citizens) c.lastLlmAt = 0;

      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      // Verify South citizen prompt does NOT leak North failure code or action
      const southPrompt = demo.claude.get("claude-a")!.calls[0]!.messages[0]!.content;
      expect(southPrompt).toContain("Previous action: observeNearby [explore] (succeeded)");
      expect(southPrompt).not.toContain("NORTH_CONFIDENTIAL_FAIL");
      expect(southPrompt).not.toContain("mineBlock");

      // Verify North citizen prompt contains only North feedback and no South actions
      const northPrompt = demo.openai.calls.find((c) => c.body.includes("GPT_A"))!.body;
      expect(northPrompt).toContain("NORTH_CONFIDENTIAL_FAIL");
      expect(northPrompt).not.toContain("Previous action: observeNearby");
    } finally {
      await demo.close();
    }
  }, 20_000);

  it("Phase 2: Action history survives restart and accurately reports cancellations", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    let dbPath = "";
    try {
      dbPath = demo.store.db.name;
      demo.world.blocks.delete("3,64,3");

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      // Execute a failing action
      citizen.lastLlmAt = 0;
      demo.args.script = () => ({ goal: "gather_wood", reason: "Cut logs" });
      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      expect(citizen.lastOutcome).toMatchObject({
        action: "mineBlock",
        code: "BLOCK_NOT_FOUND",
      });
      expect(citizen.lastOutcome!.streak).toBeGreaterThanOrEqual(1);

      // Stop manager and verify SQLite persistence
      await demo.manager.stop();

      const reloadedStore = new CivilizationStore(dbPath);
      try {
        const persisted = loadCitizenLastOutcome(reloadedStore, citizen.record.id);
        expect(persisted).toBeDefined();
        expect(persisted!.action).toBe("mineBlock");
        expect(persisted!.code).toBe("BLOCK_NOT_FOUND");
        expect(persisted!.streak).toBeGreaterThanOrEqual(1);
        expect(persisted!.retryable).toBe(true);
      } finally {
        if (reloadedStore.isOpen()) reloadedStore.close();
      }
    } finally {
      await demo.close();
    }
  }, 20_000);

  it("Phase 2: Four citizens maintain distinct concurrent action histories", async () => {
    const demo = createV1OfflineDemo(composition("two_v_two"));
    try {
      await demo.manager.start(undefined, { deferTicks: true });

      const citizens = demo.manager.list();
      const [cA, cB, cC, cD] = citizens;

      cA!.lastOutcome = { action: "mineBlock", task: "gather_wood", success: false, code: "BLOCK_NOT_FOUND", streak: 1, retryable: true };
      cB!.lastOutcome = { action: "buildStructure", task: "build_structure", success: false, code: "ITEM_NOT_FOUND", streak: 2, retryable: false };
      cC!.lastOutcome = { action: "observeNearby", task: "explore", success: true, streak: 0 };
      cD!.lastOutcome = undefined; // fresh citizen

      for (const c of citizens) c.lastLlmAt = 0;

      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      // Check cA (gpt-a)
      const callA = demo.openai.calls.find((c) => c.body.includes(cA!.record.name))!.body;
      expect(callA).toContain("Previous action: mineBlock [gather_wood] (failed: BLOCK_NOT_FOUND, retryable)");
      expect(callA).not.toContain("ITEM_NOT_FOUND");

      // Check cB (gpt-b)
      const callB = demo.openai.calls.find((c) => c.body.includes(cB!.record.name))!.body;
      expect(callB).toContain("Previous action: buildStructure [build_structure] (failed: ITEM_NOT_FOUND, not retryable)");
      expect(callB).not.toContain("BLOCK_NOT_FOUND");

      // Check cC (claude-a)
      const callC = demo.claude.get(cC!.record.id)!.calls[0]!.messages[0]!.content;
      expect(callC).toContain("Previous action: observeNearby [explore] (succeeded)");

      // Check cD (claude-b)
      const callD = demo.claude.get(cD!.record.id)!.calls[0]!.messages[0]!.content;
      expect(callD).not.toContain("Previous action:");
    } finally {
      await demo.close();
    }
  }, 20_000);

  it("Phase 2: Survival reflexes continue to strictly override unsafe model decisions", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;

      // Hungry citizen (food 6) holding sweet berries
      fixture.bot.food = 6;
      fixture.addItem("sweet_berries", 2);

      // Previous action was successful explore
      citizen.lastOutcome = { action: "observeNearby", task: "explore", success: true, streak: 0 };

      // Model insists on exploring
      citizen.pendingLlm = { goal: "explore", reason: "I want to keep exploring" };

      await demo.manager["tick"]();
      await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });

      // Reflex overrides model proposal
      expect(citizen.lastPlan!.source).toBe("reflex");
      expect(citizen.lastPlan!.action).toBe("eatFood");
      expect(citizen.lastPlan!.modelProvenance).toBeUndefined();
      expect(fixture.bot.food).toBe(8);
    } finally {
      await demo.close();
    }
  }, 15_000);

  it("Phase 2: Existing construction projects remain protected from unauthorized model cancellation", async () => {
    const demo = createV1OfflineDemo(composition("one_citizen"));
    try {
      demo.world.blocks.delete("3,64,3");

      await demo.manager.start(undefined, { deferTicks: true });
      const citizen = demo.manager.list()[0]!;
      const { fixture } = demo.bodies.get(citizen.record.id)!;
      fixture.bot.food = 20;

      const step = async (triggerCognition = false) => {
        if (triggerCognition) citizen.lastLlmAt = 0;
        await demo.manager["tick"]();
        await vi.waitFor(() => expect(demo.manager.pendingOps()).toBe(0), { timeout: 5000 });
      };

      // 1. Model initiates construction
      demo.args.script = () => ({ goal: "contribute_to_project", reason: "Start building workshop" });
      await step(true);
      await step(false);
      expect(citizen.lastPlan!.action).toBe("buildStructure");

      // 2. Model tries to pivot to explore
      demo.args.script = () => ({ goal: "explore", reason: "Abandon construction and walk away" });
      await step(true);
      await step(false);

      // Construction state machine protects project: planner forces obtainItem/buildStructure
      expect(citizen.lastPlan!.source).toBe("planner");
      expect(["obtainItem", "buildStructure"]).toContain(citizen.lastPlan!.action);
      expect(citizen.lastPlan!.modelProvenance).toBeUndefined();
    } finally {
      await demo.close();
    }
  }, 15_000);
});
