/** A community citizen who chooses to build a shelter must be able to get the materials for it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@civ/shared";
import { leaveByChoice } from "./community-config.js";
import { communityPhysicalState } from "./community-physical-state.js";
import { OfflinePhysicalWorld } from "./testing/physical-world.js";

const worlds: OfflinePhysicalWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  vi.restoreAllMocks();
});

/** One community citizen with an empty inventory, where only the given wood grows. */
function setup(wood: string, cooldownMs = "0") {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const config = loadConfig({
    DEMO_PROFILE: "none",
    HUMAN_DIRECTIVES_ENABLED: "false",
    LLM_ENABLED: "true",
    LLM_COOLDOWN_MS: cooldownMs,
    COMMUNITIES_JSON: JSON.stringify([
      { id: "north", memberIds: ["gpt-a"] },
      { id: "south", memberIds: ["claude-a"] },
    ]),
  });
  const w = new OfflinePhysicalWorld({ config });
  worlds.push(w);
  // The choice under test: a brain that decides to build, in the shape a model returns.
  w.manager["cognitionFor"] = () => ({
    name: "always-build",
    decide: async () => ({ goal: "build_shelter", priority: 1, reason: "I want a shelter" }),
  });
  const fx = w.bodies.get("gpt-a")!;
  fx.bot.food = 20;
  // Only this wood grows here.
  for (const [key, name] of w.world.blocks) if (name === "oak_log") w.world.blocks.delete(key);
  for (let i = 0; i < 24; i++)
    for (let h = 0; h < 2; h++)
      w.world.blocks.set(`${(i % 8) - 4},${64 + h},${-12 - Math.floor(i / 8) * 3}`, `${wood}_log`);
  expect(fx.items).toEqual([]);

  const north = communityPhysicalState(w.store).forCitizen("gpt-a");
  const project = () => {
    const saved = north.loadConstructionProject();
    return saved
      ? (JSON.parse(saved) as { status: string; session: { failures: string[] } })
      : undefined;
  };
  return { w, fx, project, tick: () => w.tick(["gpt-a"]) };
}

describe("community shelter from an empty inventory", () => {
  it.each(["oak", "birch", "jungle"])(
    "records a complete, closed shelter near %s trees while the model keeps choosing to build",
    async (wood) => {
      const { w, fx, project, tick } = setup(wood);
      for (let t = 0; t < 240 && project()?.status !== "COMPLETED"; t++) await tick();

      const placed = (name: string) => fx.stats.placed.filter((p) => p.name === name).length;
      expect(project()?.status).toBe("COMPLETED");
      expect(placed(`${wood}_planks`)).toBe(42);
      expect(placed(`${wood}_door`)).toBe(1);
      expect(placed("chest")).toBe(1);
      // One table inside the shelter and one to craft at, never a third.
      expect(placed("crafting_table")).toBeLessThanOrEqual(2);
      // Any click still on its way to the door has landed by now.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const door = fx.stats.placed.find((p) => p.name === `${wood}_door`)!.position;
      expect(w.world.doors.get(`${door.x},${door.y},${door.z}`)).toEqual({
        facing: "south",
        open: false,
      });
      // Nothing was handed over: the citizen dug the wood itself.
      expect(fx.stats.digs.filter((name) => name === `${wood}_log`).length).toBeGreaterThanOrEqual(
        10,
      );
    },
    120_000,
  );

  // On a real server the build stopped with "cobblestone has no crafting recipe" as soon as some was held.
  it("mines the stone that a build of someone who holds a little of it asks for", async () => {
    const { w, fx, project, tick } = setup("oak");
    for (let i = 0; i < 90; i++)
      w.world.blocks.set(`${(i % 10) - 5},64,${12 + Math.floor(i / 10)}`, "stone");
    for (const [slot, name, count] of [
      [30, "cobblestone", 5],
      [31, "wooden_pickaxe", 1],
    ] as const) {
      const stack = {
        slot,
        name,
        count,
        type: fx.bot.registry.itemsByName[name]!.id,
        metadata: null,
      };
      (fx.items as unknown[]).push(stack);
      fx.bot.inventory.slots[slot] = stack as never;
    }
    const errors: string[] = [];
    w.manager.events.on((event) => {
      if (event.type === "TaskFailed") errors.push(String(event.payload.error));
    });
    for (let t = 0; t < 240 && project()?.status !== "COMPLETED"; t++) await tick();
    expect(errors.filter((error) => error.includes("no crafting recipe"))).toEqual([]);
    expect(project()?.status).toBe("COMPLETED");
  }, 120_000);

  it("completes one after leaving its community, gathering and crafting everything alone", async () => {
    const { w, fx, tick } = setup("oak");
    expect(leaveByChoice(w.store, "gpt-a")).toBe("north");
    const status = () => {
      const saved = communityPhysicalState(w.store).forCitizen("gpt-a").loadConstructionProject();
      return saved ? (JSON.parse(saved) as { status: string }).status : undefined;
    };
    const receipt = () =>
      w.manager.list().find((c) => c.record.id === "gpt-a")!.lastOutcome?.promptReceipts
        ?.lastChosenActionOutcome;
    let steps = 0;
    for (let t = 0; t < 240 && status() !== "COMPLETED"; t++) {
      await tick();
      if (status() === "COMPLETED" || !receipt()?.success) continue;
      steps++;
      // Gathering, crafting and placing are steps: none may be told as a completed shelter.
      expect(receipt()).toMatchObject({ task: "build_shelter", unfinished: true });
    }
    expect(status()).toBe("COMPLETED");
    expect(steps).toBeGreaterThan(5);
    expect(receipt()).toMatchObject({ task: "build_shelter", success: true });
    expect(receipt()?.unfinished).toBeUndefined();
    expect(fx.stats.digs.filter((name) => name === "oak_log").length).toBeGreaterThanOrEqual(10);
    expect(w.store.getCommunityDirectory().communityOf("gpt-a")).toBeUndefined();
    // Every table it put down is its own, so it may craft at them afterwards.
    const tables = fx.stats.placed.filter((p) => p.name === "crafting_table").length;
    expect(tables).toBeGreaterThan(0);
    expect(
      communityPhysicalState(w.store)
        .forCitizen("gpt-a")
        .accessibleAssets()
        .filter((asset) => asset.kind === "crafting_table"),
    ).toHaveLength(tables);
  }, 120_000);

  it("needs a new decision to build only after a failure, not while gathering and crafting", async () => {
    const { w, project, tick } = setup("oak", "3600000");
    const citizen = w.manager.list().find((c) => c.record.id === "gpt-a")!;
    citizen.lastLlmAt = Date.now();
    const seen: string[] = [];
    w.manager.events.on((event) => void seen.push(event.type));
    const decide = () =>
      (citizen.pendingLlm = { goal: "build_shelter", priority: 1, reason: "I want a shelter" });
    decide();
    for (let t = 0; t < 240 && project()?.status !== "COMPLETED"; t++) {
      const failures = seen.filter((type) => type === "TaskFailed").length;
      await tick();
      if (seen.filter((type) => type === "TaskFailed").length > failures) decide();
    }
    expect(project()?.status).toBe("COMPLETED");
    expect(seen).not.toContain("ModelChoiceDisplaced");
  }, 120_000);

  it("does not record a shelter whose door it cannot close", async () => {
    const { w, fx, project, tick } = setup("oak");
    // The door opens for the citizen and then will not swing back.
    const activate = fx.bot.activateBlock.bind(fx.bot);
    let opened = false;
    fx.bot.activateBlock = async (block: Parameters<typeof activate>[0]) => {
      if (block.name === "oak_door") {
        if (opened) return;
        opened = true;
      }
      return activate(block);
    };
    const failures = () => project()?.session.failures ?? [];
    for (let t = 0; t < 240 && !failures().includes("DOOR_LEFT_OPEN"); t++) await tick();

    expect(failures()).toContain("DOOR_LEFT_OPEN");
    expect(project()?.status).not.toBe("COMPLETED");
    expect([...w.world.doors.values()].every((door) => door.open)).toBe(true);
  }, 120_000);

  it("keeps checking a finished shelter whose chest will not open", async () => {
    const { fx, project, tick } = setup("oak");
    fx.bot.openContainer = async () => {
      throw new Error("chest will not open");
    };
    const failures = () => project()?.session.failures ?? [];
    for (let t = 0; t < 240 && !failures().includes("WORKSTATION_UNREACHABLE"); t++) await tick();
    expect(failures()).toContain("WORKSTATION_UNREACHABLE");
    // Every block now matches, which must not record it complete on the next build.
    for (let t = 0; t < 8; t++) await tick();
    expect(failures()).toContain("WORKSTATION_UNREACHABLE");
    expect(project()?.status).not.toBe("COMPLETED");
  }, 120_000);
});
