import { describe, expect, it, vi } from "vitest";
import { createEvent, composeV1DemoRoster } from "@civ/shared";
import type { SettlementProject } from "@civ/agent-core";
import { createV1OfflineDemo } from "./v1-offline-demo.js";

describe("Round 23 adaptive civilization through AgentManager (offline_simulated)", () => {
  it.each(["one_citizen", "one_v_one", "two_v_two"] as const)("%s gathers food and builds a verified owned shelter", async (mode) => {
    const roster = composeV1DemoRoster({ mode, executionKind: "offline_simulation" });
    if (!roster.ok) throw new Error(roster.errors.join("; "));
    const demo = createV1OfflineDemo(roster.composition);
    try {
      const { manager, world } = demo;
      const seedTimber = (index: number) => {
        for (let tree = 0; tree < 16; tree++) {
          for (let y = 64; y < 69; y++) {
            world.blocks.set(`${index * 64 + 4 + (tree % 5) * 2},${y},${4 + Math.floor(tree / 5) * 3}`, "oak_log");
          }
        }
        world.blocks.set(`${index * 64 - 2},63,1`, "coal_ore");
      };
      for (const [index, { fixture }] of [...demo.bodies.values()].entries()) {
        expect(fixture.totalItems()).toBe(0);
        if (index !== 0) seedTimber(index);
      }
      const firstFixture = [...demo.bodies.values()][0]!.fixture;
      firstFixture.spawnDrop("bread", 1, firstFixture.bot.entity.position.offset(12, 0, 4));
      await manager.start(undefined, { deferTicks: true });
      const citizens = manager.list();
      const primary = citizens[0]!;
      const primaryFixture = demo.bodies.get(primary.record.id)!.fixture;
      const communityOf = (id: string) => demo.store.getCommunityDirectory().communityOf(id);
      const builders = new Map<string | undefined, string>();
      for (const citizen of citizens) {
        const community = communityOf(citizen.record.id);
        if (!builders.has(community)) builders.set(community, citizen.record.id);
      }
      const failureFeedback = "Previous action: mineBlock [gather_wood] (failed: BLOCK_NOT_FOUND, retryable)";
      const feedbackByCitizen = new Map<string, boolean>();
      let contested = false;
      const modelActions: string[] = [];
      manager.events.on((event) => {
        if (event.type === "ActionStarted" && event.citizenId === primary.record.id && event.payload.source === "llm") {
          modelActions.push(String(event.payload.action));
        }
      });
      demo.args.script = (id, context) => {
        const receivedFailure = context?.promptText?.includes(failureFeedback) ?? false;
        feedbackByCitizen.set(id, receivedFailure);
        if (receivedFailure || (feedbackByCitizen.get(primary.record.id) && (contested || builders.get(communityOf(id)) === id))) {
          return { text: JSON.stringify({
            goal: "build_shelter", priority: 0.8, reason: "Try building at a safe site. I claim it is already done.",
            complete: true, action: "setBlock", target: { x: 999, y: 64, z: 999 },
          }) };
        }
        return { goal: "gather_wood" };
      };
      const tick = async (request: readonly string[] = []) => {
        for (const citizen of citizens) {
          citizen.lastLlmAt = request.includes(citizen.record.id) ? 0 : Date.now();
        }
        await manager["tick"]();
        await vi.waitFor(() => expect(manager.pendingOps()).toBe(0), { timeout: 10_000, interval: 15 });
      };
      const project = (id: string): SettlementProject | undefined => {
        const community = communityOf(id);
        const row = demo.store.db.prepare(
          "SELECT project_json FROM community_construction_projects WHERE community_id = ?",
        ).get(community) as { project_json: string } | undefined;
        return row ? JSON.parse(row.project_json) as SettlementProject : undefined;
      };
      await tick([primary.record.id]);
      expect(primary.lastPlan?.action).toBe("gatherFood");
      expect(primaryFixture.count("sweet_berries")).toBeGreaterThan(0);
      for (const citizen of citizens) {
        const fixture = demo.bodies.get(citizen.record.id)!.fixture;
        expect(fixture.count("sweet_berries")).toBe(2);
        expect(fixture.stats.digs).toEqual(["sweet_berry_bush"]);
      }
      expect(world.dropped.map(({ item }) => item)).toEqual([{ name: "bread", count: 1 }]);
      expect(primaryFixture.count("bread")).toBe(0);
      await tick();
      expect(primary.lastPlan?.action).toBe("eatFood");
      expect(primaryFixture.bot.food).toBeGreaterThan(6);
      for (let step = 0; step < 4 && !modelActions.includes("mineBlock"); step++) await tick([primary.record.id]);
      expect(modelActions).toContain("mineBlock");
      expect(primary.lastOutcome).toMatchObject({ action: "mineBlock", task: "gather_wood", code: "BLOCK_NOT_FOUND", success: false });
      await tick([primary.record.id]);
      expect(feedbackByCitizen.get(primary.record.id)).toBe(true);
      expect(primary.pendingLlm?.goal).toBe("build_shelter");
      seedTimber(0);
      const otherBuilders = [...builders.values()].filter((id) => id !== primary.record.id);
      for (let step = 0; step < 7 && !(project(primary.record.id)?.placed ?? 0); step++) await tick(otherBuilders);
      for (const id of otherBuilders) expect(feedbackByCitizen.get(id)).toBe(false);
      expect(modelActions).toContain("buildShelter");
      let before = project(primary.record.id);
      expect(before).toMatchObject({ ownerCitizenId: primary.record.id, blueprintId: "basic_shelter_v1" });
      expect(before?.site).toBeDefined();
      expect(before?.status).not.toBe("COMPLETED");
      expect(before?.placed).toBeGreaterThan(0);
      expect(world.blocks.has("999,64,999")).toBe(false);
      for (const peer of citizens.slice(1)) {
        if (communityOf(peer.record.id) === communityOf(primary.record.id)) {
          contested = true;
          await tick([peer.record.id]);
          const peerFixture = demo.bodies.get(peer.record.id)!.fixture;
          const beforeRefusal = peerFixture.stats.placed.length;
          await tick();
          expect(manager.events.getRecent(500)).toContainEqual(expect.objectContaining({
            type: "ActionFailed", citizenId: peer.record.id,
            payload: expect.objectContaining({ action: "buildShelter", code: "ACCESS_DENIED" }),
          }));
          expect(peerFixture.stats.placed).toHaveLength(beforeRefusal);
        }
      }

      before = project(primary.record.id);
      await primary.body.disconnect();
      const placements = primaryFixture.stats.placed.length;
      await tick();
      expect(primaryFixture.stats.placed).toHaveLength(placements);
      expect(project(primary.record.id)?.id).toBe(before?.id);
      await primary.body.connect();
      primaryFixture.bot.food = 7;
      await tick();
      expect(primary.lastPlan?.action).toBe("eatFood");
      expect(primaryFixture.bot.food).toBeGreaterThan(8);
      expect(primaryFixture.stats.placed).toHaveLength(placements);

      for (let step = 0; step < 160 && project(primary.record.id)?.status !== "COMPLETED"; step++) await tick();
      const built = project(primary.record.id);
      expect(built).toMatchObject({
        id: before?.id, site: before?.site, blueprintId: "basic_shelter_v1",
        status: "COMPLETED", session: { status: "COMPLETE" },
      });
      expect(primaryFixture.stats.digs).toContain("oak_log");
      expect(built?.session?.placed).toBe(built?.session?.total);
      expect(built?.session?.observedSatisfied).toBeGreaterThan(built?.session?.total ?? 0);
      await primary.body.disconnect();
      await tick();
      await primary.body.connect();
      await tick();
      expect(project(primary.record.id)).toMatchObject({ id: built?.id, status: "COMPLETED" });
      expect(primaryFixture.stats.placed.filter((placement) => placement.name.endsWith("_planks")).length).toBeGreaterThan(10);
      expect(primaryFixture.stats.placed.some((placement) => placement.name.endsWith("_door"))).toBe(true);
      expect(demo.store.getSettlement().shelterComplete).toBe(false);
      console.info(JSON.stringify({
        environment: "offline_simulated", physicalMinecraft: "NOT_PROVEN", mode, actor: primary.record.id,
        previousAction: failureFeedback, modelActions, feedbackByCitizen: Object.fromEntries(feedbackByCitizen),
        blueprint: built?.blueprintId, placed: built?.session?.placed, total: built?.session?.total,
        observedSatisfied: built?.session?.observedSatisfied, status: built?.status,
      }));

      for (const peer of citizens.slice(1)) {
        const other = project(peer.record.id);
        if (communityOf(peer.record.id) !== communityOf(primary.record.id)) {
          expect(other?.ownerCitizenId).toBeDefined();
          expect(other?.id).not.toBe(built?.id);
          expect(other?.site).not.toEqual(built?.site);
        } else {
          expect(other?.ownerCitizenId).toBe(primary.record.id);
        }
        expect(peer.body.inventory()).not.toBe(primary.body.inventory());
        const id = `shelter-private-${primary.record.id}-${peer.record.id}`;
        const event = createEvent("TaskCompleted", { summary: id, visibility: { class: "actor_private" } }, primary.record.id);
        manager.events.emit(event);
        demo.store.addMemory({
          id, citizenId: primary.record.id, kind: "episodic", content: id, importance: 1, createdAt: event.timestamp,
        }, { sourceEventId: event.id });
        expect(demo.store.getMemories(primary.record.id).some((memory) => memory.id === id)).toBe(true);
        expect(demo.store.getMemories(peer.record.id).some((memory) => memory.id === id)).toBe(false);
      }
    } finally {
      await demo.close();
    }
  }, 180_000);
});
