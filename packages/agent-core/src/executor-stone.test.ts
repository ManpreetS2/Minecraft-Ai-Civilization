/** What mine_stone reports and leaves in memory: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import { field, landWorld } from "@civ/minecraft-adapter/testing/land";
import { createPaperServer, standStill, walkAgain } from "@civ/skills/testing/paper-server";
import { completionMemoryForTask, executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { CivilizationStore } from "./store.js";
import { lastOutcomeFrom } from "./task-recovery.js";

let server: Awaited<ReturnType<typeof createPaperServer>>;
let store: CivilizationStore;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  standStill();
  store = new CivilizationStore(":memory:");
  server = await createPaperServer({
    latencyMs: 40,
    inventory: { 36: { name: "stone_pickaxe", count: 1 } },
  });
});
afterEach(async () => {
  await server.stop();
  store.close();
  walkAgain();
  vi.restoreAllMocks();
});

const plan = { goal: "mine_stone", task: "mine_stone", action: "mineBlock" } as PlannedTask;
/** Runs the task, and `act` a moment after the start of every dig. */
async function mine(act: (at: { x: number; y: number; z: number }) => void = () => undefined) {
  let seen = 0;
  const watch = setInterval(() => {
    const digs = server.sent.filter((s) => s.name === "block_dig" && s.packet.status === 0);
    for (const { packet } of digs.slice(seen)) setTimeout(() => act(packet.location), 100);
    seen = digs.length;
  }, 1);
  const result = await executePlan(server.ctx, plan, store, new EventBus());
  clearInterval(watch);
  return { result, memory: completionMemoryForTask("mine_stone", result), digs: seen };
}

it("does not remember stone that someone else broke as its own work", async () => {
  const { result, memory, digs } = await mine((at) => server.breakByOther(at));
  expect(result).toMatchObject({ success: false, code: "TARGET_GONE" });
  expect(memory).toBe("Task mine_stone failed: Someone or something else broke the stone first");
  expect(digs).toBe(2);
}, 15_000);

it("keeps its own dig a success when the drop was not picked up, and says so", async () => {
  const { result, memory, digs } = await mine();
  expect(lastOutcomeFrom(plan, result)).toMatchObject({ success: true });
  expect(result).toMatchObject({ success: true, data: { name: "stone", stoneGained: 0 } });
  expect(memory).toBe("Broke stone, but had not picked up anything from it when the task ended");
  expect(digs).toBe(1);
}, 15_000);

it("remembers mined stone that it holds", async () => {
  const { result, memory } = await mine(() => server.give(37, { name: "cobblestone", count: 1 }));
  expect(result).toMatchObject({ success: true, data: { stoneGained: 1 } });
  expect(memory).toBe("Completed mine_stone");
}, 15_000);

it.each([0, 2])(
  "claims neither itself nor another when nothing tells who broke the stone, given %i meanwhile",
  async (given) => {
    const { result, memory } = await mine((at) => {
      if (given) server.give(37, { name: "cobblestone", count: given });
      server.setBlock(at, "air");
    });
    expect(memory).toBe(
      `The stone you were digging went, by whom is not known; you hold ${given || "no"} more stone than before`,
    );
    expect(result).toMatchObject({
      success: true,
      data: { brokenBy: "unknown", stoneGained: given },
    });
  },
  15_000,
);

/** A meadow with stone four blocks down; `hole` is open to the sky. The body has what the skills ask of a real one. */
function meadow(items: string[], hole = false) {
  walkAgain();
  const land = landWorld(
    field((x, y, z) => {
      if (y > 63 || (hole && x === 0 && z === 0 && y > 58)) return "air";
      return y === 63 ? "grass_block" : y > 60 ? "dirt" : "stone";
    }),
    [0.5, hole ? 59 : 64, 0.5],
  );
  const held = items.map((name) => ({ name, count: 1, type: 1, slot: 36 }));
  Object.assign(land.bot, {
    inventory: { slots: [], items: () => held },
    equip: async () => undefined,
    findBlocks: () => [],
    findBlock: () => null,
    nearestEntity: () => null,
  });
  const body = { position: () => land.bot.entity.position };
  const ctx = { ...server.ctx, bot: land.bot, body } as unknown as typeof server.ctx;
  const run = async (what: PlannedTask) => {
    const result = await executePlan(ctx, what, store, new EventBus());
    land.close();
    return { result, y: land.bot.entity.position.y };
  };
  return run;
}

it.each([
  ["with a pickaxe digs down to", ["stone_pickaxe"], true],
  ["with bare hands leaves", [], false],
])(
  "%s the stone under a meadow that no path leads to",
  async (_, items, reached) => {
    const { result, y } = await meadow(items)(plan);
    expect(result.success, JSON.stringify(result)).toBe(reached);
    if (reached) expect(result).toMatchObject({ data: { name: "stone", excavated: true } });
    else expect(y).toBeGreaterThanOrEqual(64);
  },
  60_000,
);

it("gets out of a hole first when the chosen work is somewhere else", async () => {
  const { y } = await meadow([], true)({ ...plan, task: "explore", action: "wander" });
  expect(y).toBeGreaterThanOrEqual(64);
}, 60_000);

it("stays in the hole to mine on", async () => {
  const { y } = await meadow(["stone_pickaxe"], true)(plan);
  expect(y).toBeLessThan(60);
}, 60_000);
