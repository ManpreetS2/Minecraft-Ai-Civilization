/** Mining, farming and hunting pick up with pickupDroppedItem: a drop in water must not lure a citizen in. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { ok } from "@civ/shared";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { pickupDroppedItem } from "./inventory-service.js";
import { createPaperServer } from "./testing/paper-server.js";

let server: Awaited<ReturnType<typeof createPaperServer>>;
const walk = vi.fn(async (_bot: unknown, target: { x: number; y: number; z: number }) => {
  if (Math.floor(target.x) === 11) server.give(36, { name: "oak_log", count: 1 });
  return ok({ position: target, distance: 1 }, 1);
});

afterEach(async () => {
  await server.stop();
  setNavigationBackend(createNavigationBackend("pathfinder"));
  walk.mockClear();
});

async function drops(...xs: number[]) {
  const water = { at: { x: 5, y: 64, z: 8 }, name: "water" };
  server = await createPaperServer({ blocks: [water] });
  setNavigationBackend({
    ...createNavigationBackend("pathfinder"),
    navigateToPosition: walk,
    navigateNear: walk,
  });
  xs.forEach((x, index) => {
    const entity = { id: 50 + index, name: "item", position: new Vec3(x + 0.5, 64.1, 8.5) };
    (server.bot.entities as Record<number, unknown>)[entity.id] = entity;
  });
}

describe("pickupDroppedItem and water", () => {
  it("leaves a drop in water and says so", async () => {
    await drops(5);
    const result = await pickupDroppedItem(server.ctx, undefined, 8);
    expect(walk).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      code: "PICKUP_FAILED",
      error: "The dropped items lie in water, out of safe reach",
    });
  });

  it("waits for a drop in water that is already within reach", async () => {
    // 0.9 blocks away: the server hands it over by itself, without a step.
    await drops();
    const near = server.bot.entity.position.offset(0.9, 0, 0);
    server.setBlock(near.floored(), "water");
    await server.settle();
    (server.bot.entities as Record<number, unknown>)[50] = { id: 50, name: "item", position: near };
    setTimeout(() => server.give(36, { name: "oak_log", count: 1 }), 450);
    const result = await pickupDroppedItem(server.ctx, undefined, 8);
    expect(result).toMatchObject({ success: true, data: { collected: 1 } });
    expect(walk).not.toHaveBeenCalled();
  });

  it("does not follow a drop that drifts into water while it waits for another", async () => {
    await drops(11);
    const entities = server.bot.entities as Record<number, { position: Vec3 } | unknown>;
    // Within reach, but the server never hands it over.
    entities[40] = { id: 40, name: "item", position: server.bot.entity.position.offset(0.9, 0, 0) };
    const drifting = entities[50] as { position: Vec3 };
    setTimeout(() => (drifting.position = new Vec3(5.5, 64.1, 8.5)), 500);
    const result = await pickupDroppedItem(server.ctx, undefined, 8);
    expect(walk).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, code: "PICKUP_FAILED" });
  }, 15_000);

  it("still picks up the one on land", async () => {
    await drops(5, 11);
    const result = await pickupDroppedItem(server.ctx, undefined, 8);
    expect(result).toMatchObject({ success: true, data: { collected: 1 } });
    expect(walk.mock.calls.map(([, target]) => Math.floor(target.x))).toEqual([11]);
  });
});
