/** A shelter build stopped halfway must resume correctly, or stop and say why. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus, type Vec3 } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { starterHut, worldBlocks } from "./blueprint.js";
import { executePlan } from "./executor.js";
import { CivilizationStore } from "./store.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

const plan = {
  goal: "build_shelter",
  task: "build_shelter",
  action: "buildShelter" as const,
  source: "planner" as const,
  reason: "shelter",
  priority: 1,
};

/** Twenty ticks in: the floor and some wall are up. */
async function halfBuilt() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = await loadCraftFixture({ trees: [], inventory: [{ name: "oak_log", count: 24 }] });
  setNavigationBackend(fx.nav as NavigationBackend);
  const world = (fx as unknown as { world: Map<string, string> }).world;
  const path = join(mkdtempSync(join(tmpdir(), "civ-interrupt-")), "state.sqlite");
  let store = new CivilizationStore(path);
  const tick = () => executePlan(fx.ctx, plan, store, new EventBus());
  for (let i = 0; i < 20; i += 1) await tick();
  const origin = store.getSettlement().origin!;
  const key = (dx: number, dy: number, dz: number) =>
    `${origin.x + dx},${origin.y + dy},${origin.z + dz}`;

  /** Ticks until the hut is complete or the same refusal comes three times. */
  const finish = async () => {
    const errors: string[] = [];
    let complete = false;
    for (let i = 0; i < 90 && !complete && errors.length < 3; i += 1) {
      const result = await tick();
      if (result.success) complete = (result.data as { complete?: boolean }).complete === true;
      else errors.push(`${result.code}: ${result.error}`);
    }
    return { complete, errors };
  };
  const built = () =>
    worldBlocks(starterHut(), origin).filter(({ position, block }) => {
      const actual = world.get(`${position.x},${position.y},${position.z}`);
      return block === "torch" ? actual?.endsWith("_planks") : actual === block;
    }).length;
  return {
    fx,
    world,
    key,
    finish,
    built,
    origin: (): Vec3 | undefined => store.getSettlement().origin,
    restart: () => {
      store.close();
      store = new CivilizationStore(path);
    },
    close: () => store.close(),
    start: origin,
  };
}

const loseInventory = (fx: Awaited<ReturnType<typeof halfBuilt>>["fx"]) => {
  fx.items.splice(0);
  const bot = fx.bot as unknown as { inventory: { slots: unknown[] }; heldItem: unknown };
  bot.inventory.slots.fill(null);
  bot.heldItem = null;
};

describe("an interrupted shelter build", () => {
  it("resumes the same hut after a restart", async () => {
    const hut = await halfBuilt();
    expect(hut.built()).toBeLessThan(46);
    hut.restart();
    expect(await hut.finish()).toEqual({ complete: true, errors: [] });
    expect(hut.built()).toBe(46);
    expect(hut.origin()).toEqual(hut.start);
    hut.close();
  }, 30_000);

  it("resumes after actions are cancelled by a disconnect", async () => {
    const hut = await halfBuilt();
    const abort = new AbortController();
    abort.abort();
    hut.fx.ctx.signal = abort.signal;
    const before = hut.built();
    const stopped = await hut.finish();
    expect(stopped.complete).toBe(false);
    expect(stopped.errors[0]).toMatch(/^CANCELLED: /);
    expect(hut.built()).toBe(before);
    hut.fx.ctx.signal = undefined;
    hut.restart();
    expect(await hut.finish()).toEqual({ complete: true, errors: [] });
    hut.close();
  }, 30_000);

  it("gathers again and resumes after a death empties the inventory", async () => {
    const hut = await halfBuilt();
    loseInventory(hut.fx);
    Object.assign(hut.fx.bot.entity.position, { x: 12.5, z: 12.5 });
    for (let i = 0; i < 24; i += 1)
      hut.world.set(`${14 + (i % 6)},64,${12 + Math.floor(i / 6)}`, "oak_log");
    hut.restart();
    expect((await hut.finish()).complete).toBe(true);
    expect(hut.built()).toBe(46);
    hut.close();
  }, 60_000);

  it("says why when a death leaves no wood to be had", async () => {
    const hut = await halfBuilt();
    loseInventory(hut.fx);
    const { complete, errors } = await hut.finish();
    expect(complete).toBe(false);
    expect(errors[0]).toMatch(/^BLOCK_NOT_FOUND: Could not collect/);
    hut.close();
  }, 30_000);

  it.each([
    ["floor", [0, 0, 0]],
    ["wall", [0, 1, 0]],
  ])(
    "replaces a stolen %s block",
    async (_part, [dx, dy, dz]) => {
      const hut = await halfBuilt();
      expect(hut.world.delete(hut.key(dx!, dy!, dz!))).toBe(true);
      expect(await hut.finish()).toEqual({ complete: true, errors: [] });
      expect(hut.built()).toBe(46);
      hut.close();
    },
    30_000,
  );

  it.each([
    ["a wall", [0, 2, 1], "dirt", "PLACE_FAILED", "dirt already occupies that cell"],
    [
      "the doorway",
      [2, 1, 0],
      "cobblestone",
      "PURPOSELESS_PLACEMENT",
      "cobblestone already occupies the doorway",
    ],
    [
      "the top of the doorway",
      [2, 2, 0],
      "gravel",
      "PURPOSELESS_PLACEMENT",
      "gravel already occupies the doorway",
    ],
  ] as const)(
    "names a foreign block in %s",
    async (_where, [dx, dy, dz], block, code, reason) => {
      const hut = await halfBuilt();
      hut.world.set(hut.key(dx, dy, dz), block);
      const { complete, errors } = await hut.finish();
      expect(complete).toBe(false);
      expect(errors[0]).toMatch(new RegExp(`^${code}: .*${reason}`));
      // Left as it was: someone else's block is not broken or overwritten.
      expect(hut.world.get(hut.key(dx, dy, dz))).toBe(block);
      hut.close();
    },
    30_000,
  );
});
