/** On a real server a citizen gave up on food nine times in the second it asked: it looked once and never walked on. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fail, ok } from "@civ/shared";
import type * as Skills from "@civ/skills";
import type { SkillContext } from "@civ/skills";

const { wander, huntAnimal } = vi.hoisted(() => ({ wander: vi.fn(), huntAnimal: vi.fn() }));
vi.mock("@civ/skills", async (original) => ({
  ...(await original<typeof Skills>()),
  wander,
  huntAnimal,
  isHuntable: () => true,
  collectItem: vi.fn(async () => ok({}, 1)),
}));
const { gatherFood } = await import("./executor.js");

const mob = (id: number, name: string, hostile = false) => ({
  ...{ id, name, hostile, type: "mob" },
  ...{ position: { x: 0, y: 64, z: 0 }, distance: 10 },
});

function setup({ tick = 1_000, cowAfter = Infinity, zombie = false } = {}) {
  const items: Array<{ name: string; count: number }> = [];
  let walks = 0;
  wander.mockImplementation(async () => {
    walks += 1;
    return ok({ position: { x: 0, y: 64, z: 0 } }, 10);
  });
  huntAnimal.mockImplementation(async (_ctx: SkillContext, entityId: number) => {
    items.push({ name: "beef", count: 2 });
    return ok({ entityId, hits: 4 }, 10);
  });
  const nearby = () => [
    ...(walks >= cowAfter ? [mob(7, "cow")] : []),
    ...(zombie ? [mob(8, "zombie", true)] : []),
  ];
  const ctx = {
    citizenId: "citizen_atlas",
    body: { nearbyEntities: nearby, unreachable: { has: () => false } },
    bot: {
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {},
      time: { timeOfDay: tick },
      inventory: { items: () => items },
      registry: { blocksByName: {} },
      findBlocks: () => [],
      blockAt: () => null,
    },
  } as unknown as SkillContext;
  return ctx;
}

describe("looking for food on foot", () => {
  beforeEach(() => vi.clearAllMocks());

  it("walks on until an animal is in sight, and hunts it", async () => {
    const result = await gatherFood(setup({ cowAfter: 2 }));
    expect(result).toMatchObject({ success: true, data: { foodGained: 2, source: "cow" } });
    expect(wander).toHaveBeenCalledTimes(2);
  });

  it("does not walk when an animal is in sight already", async () => {
    expect(await gatherFood(setup({ cowAfter: 0 }))).toMatchObject({ success: true });
    expect(wander).not.toHaveBeenCalled();
  });

  it("leaves an animal it could not get to, and looks for another", async () => {
    const ctx = setup({ cowAfter: 0 });
    huntAnimal.mockImplementation(async () => fail("ENTITY_ESCAPED", "got away", 20_000, true));
    expect(await gatherFood(ctx)).toMatchObject({ code: "ENTITY_ESCAPED" });
    expect(await gatherFood(ctx)).toMatchObject({
      code: "FOOD_NOT_FOUND",
      error: expect.stringMatching(/could not get to it/),
    });
    expect(huntAnimal).toHaveBeenCalledTimes(1);
    expect(wander).toHaveBeenCalled();
  });

  it("gives up after three walks one way, and says it looked", async () => {
    const result = await gatherFood(setup());
    expect(result).toMatchObject({
      code: "FOOD_NOT_FOUND",
      error: expect.stringMatching(/looked from 3 more places/),
    });
    const angles = wander.mock.calls.map((call) => call[2]);
    expect(new Set(angles).size).toBe(1);
  });

  it("turns where the way is blocked", async () => {
    const ctx = setup();
    wander.mockImplementation(async () => fail("PATH_BLOCKED", "a cliff", 5, true));
    expect(await gatherFood(ctx)).toMatchObject({ code: "FOOD_NOT_FOUND" });
    expect(new Set(wander.mock.calls.map((call) => call[2])).size).toBe(3);
  });

  it.each([{ tick: 12_500 }, { zombie: true }])("stays where it is with %o", async (when) => {
    expect(await gatherFood(setup(when))).toMatchObject({ code: "FOOD_NOT_FOUND" });
    expect(wander).not.toHaveBeenCalled();
  });

  it("stops when it is told to", async () => {
    const ctx = setup();
    const stop = new AbortController();
    ctx.signal = stop.signal;
    wander.mockImplementation(async () => {
      stop.abort();
      return fail("CANCELLED", "stopped", 5, false);
    });
    expect(await gatherFood(ctx)).toMatchObject({ code: "CANCELLED" });
    expect(wander).toHaveBeenCalledTimes(1);
  });
});
