import { afterEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { smeltItem, type SkillContext } from "@civ/skills";
import { createMineflayerCraftFixture } from "../../skills/src/testing/mineflayer-craft-fixture.js";
import { EventBus } from "@civ/shared";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { rememberWorkstation } from "./workstations.js";
import { createActionBoundary, LATE_WRITE_REFUSED } from "./action-boundary.js";

const cell = { x: 8, y: 64, z: 8 };
const beef = { name: "beef", type: 1, count: 1 };
const coal = { name: "coal", type: 2, count: 1 };
const cooked = { name: "cooked_beef", type: 3, count: 1 };

function body() {
  const fixture = createMineflayerCraftFixture();
  fixture.addItem("beef", 1);
  fixture.addItem("coal", 1);
  const writes: string[] = [];
  const client = { write: (packet: string, _data: unknown) => { writes.push(packet); } };
  const ctx: SkillContext = {
    ...fixture.ctx,
    bot: Object.assign(fixture.ctx.bot, {
      blockAt: () => ({ name: "furnace", position: new Vec3(cell.x, cell.y, cell.z) }),
      lookAt: async () => undefined,
    }),
  };
  return { ctx, fixture, writes, client, boundary: createActionBoundary(() => client), nav: fixture.nav };
}

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("shared furnace ownership through the action boundary", () => {
  it("evicts an explicitly observed stale legacy furnace", async () => {
    const citizen = body();
    const store = new CivilizationStore(":memory:");
    try {
      rememberWorkstation(store, "furnace", cell);
      expect(store.getSettlement().workstations?.furnaces).toEqual([cell]);
      Object.assign(citizen.ctx.bot, { blockAt: () => ({ name: "air" }) });
      const result = await executePlan(citizen.ctx, {
        goal: "survive", action: "smeltItem", task: "smelt_item", target: cell, item: "beef",
        priority: 1, source: "reflex", reason: "stale-workstation regression",
      }, store, new EventBus());
      expect(result).toMatchObject({ success: false, code: "WORKSTATION_UNAVAILABLE" });
      expect(store.getSettlement().workstations?.furnaces).toEqual([]);
    } finally {
      store.close();
    }
  });

  it.each(["input", "fuel", "output"] as const)("never transfers pre-existing %s for either citizen", async (slot) => {
    const first = body();
    const second = body();
    setNavigationBackend(first.nav);
    const transfer = vi.fn();
    const slots = { input: beef, fuel: coal, output: cooked };
    const furnace = {
      inputItem: () => slot === "input" ? slots.input : null,
      fuelItem: () => slot === "fuel" ? slots.fuel : null,
      outputItem: () => slot === "output" ? slots.output : null,
      putInput: transfer, putFuel: transfer, takeInput: transfer, takeFuel: transfer, takeOutput: transfer,
      close: () => undefined,
    };
    for (const citizen of [first, second]) {
      Object.assign(citizen.ctx.bot, { openFurnace: async () => furnace });
      const receipt = await citizen.boundary.run("cook", (signal) =>
        smeltItem({ ...citizen.ctx, signal }, "beef", "cooked_beef", 1, cell), { timeoutMs: 1_000 });
      expect(receipt, JSON.stringify(receipt)).toMatchObject({ success: false, code: "CONTAINER_BUSY" });
      expect(citizen.writes).toEqual([]);
    }
    expect(transfer).not.toHaveBeenCalled();
  });

  it("locks a shared furnace, records incomplete cancellation cleanup and refuses late clicks", async () => {
    const first = body();
    const second = body();
    setNavigationBackend(first.nav);
    const controller = new AbortController();
    let ready!: () => void;
    const loaded = new Promise<void>((resolve) => { ready = resolve; });
    let input: typeof beef | null = null;
    let fuel: typeof coal | null = null;
    let late!: Promise<unknown>;
    const click = () => first.client.write("window_click", {});
    const furnace = {
      inputItem: () => input,
      fuelItem: () => fuel,
      outputItem: () => null,
      putInput: async (type: number, _metadata: unknown, count: number) => {
        click();
        expect(first.fixture.removeItem(type, count)).toBe(true);
        input = { ...beef, type, count };
      },
      putFuel: async (type: number, _metadata: unknown, count: number) => {
        click();
        expect(first.fixture.removeItem(type, count)).toBe(true);
        fuel = { ...coal, type, count };
        ready();
      },
      takeInput: async () => { click(); first.fixture.addItem("beef", 1); input = null; },
      takeFuel: async () => {
        late = new Promise((resolve) => setTimeout(() => {
          try { click(); resolve("unexpected write"); } catch (error) { resolve(error); }
        }, 230));
        throw new Error("server refused fuel recovery");
      },
      close: () => undefined,
    };
    Object.assign(first.ctx.bot, { openFurnace: async () => furnace });
    const otherOpen = vi.fn(async () => furnace);
    Object.assign(second.ctx.bot, { openFurnace: otherOpen });
    const pending = first.boundary.run("cook", (signal) =>
      smeltItem({ ...first.ctx, signal }, "beef", "cooked_beef", 1, cell),
    { timeoutMs: 2_000, signal: controller.signal });
    await Promise.race([loaded, pending.then((receipt) => { throw new Error(JSON.stringify(receipt)); })]);
    const competing = await second.boundary.run("cook", (signal) =>
      smeltItem({ ...second.ctx, signal }, "beef", "cooked_beef", 1, cell), { timeoutMs: 1_000 });
    expect(competing).toMatchObject({ success: false, code: "CONTAINER_BUSY" });
    expect(otherOpen).not.toHaveBeenCalled();
    controller.abort();
    expect(await pending).toMatchObject({
      success: false, code: "CANCELLED",
      details: { produced: 0, cleanupFailures: ["fuel recovery failed: server refused fuel recovery"] },
    });
    expect(input).toBeNull();
    expect(fuel).toMatchObject({ name: "coal", count: 1 });
    expect(first.fixture.count("beef")).toBe(1);
    expect(first.fixture.count("coal")).toBe(0);
    expect(second.fixture.count("beef")).toBe(1);
    expect(second.fixture.count("coal")).toBe(1);
    expect(await late).toMatchObject({ code: LATE_WRITE_REFUSED });
    expect(first.writes).toEqual(["window_click", "window_click", "window_click"]);
  });
});
