/** Felling a trunk from below: on a real server a third of the logs were left lying, each after 20 s of walking. */
import { afterEach, expect, it, vi } from "vitest";
import { fail, ok } from "@civ/shared";
import type { SkillContext } from "./context.js";

const moveTo = vi.hoisted(() => vi.fn());
vi.mock("./movement.js", async (original) => ({ ...(await original<object>()), moveTo }));
const { collectItem } = await import("./gather.js");

type At = { x: number; y: number; z: number };
const at = (x: number, y: number, z: number) => ({
  ...{ x, y, z },
  distanceTo: (to: At) => Math.hypot(x - to.x, y - to.y, z - to.z),
});
afterEach(() => vi.clearAllMocks());

function setup(drops: Record<number, ReturnType<typeof at>>, leaves: number[] = []) {
  const items: Array<{ name: string; count: number }> = [];
  const entities: Record<number, { id: number; name: string; position: ReturnType<typeof at> }> =
    {};
  for (const [id, position] of Object.entries(drops))
    entities[Number(id)] = { id: Number(id), name: "item", position };
  const bot = {
    entity: { position: at(0.5, 64, 0.5) },
    entities,
    inventory: { items: () => items },
    blockAt: ({ x, y }: At) => ({
      name: y < 64 ? "dirt" : y === 67 && leaves.includes(x) ? "oak_leaves" : "air",
    }),
  };
  const ctx = {
    bot,
    body: { position: () => bot.entity.position },
  } as unknown as SkillContext;
  // Arrives only on the ground, and picks up what lies there.
  moveTo.mockImplementation(async (_ctx: unknown, to: At) => {
    if (to.y !== 64) return fail("STUCK", "no way there", 10, true);
    for (const drop of Object.values(entities))
      if (drop.position.x === to.x) {
        delete entities[drop.id];
        items.push({ name: "oak_log", count: 1 });
      }
    return ok({ position: to, distance: 0 }, 10);
  });
  return { ctx, entities };
}

it("waits until a drop has landed before it walks to it", async () => {
  const { ctx, entities } = setup({ 1: at(3.5, 67.4, 0.5) });
  setTimeout(() => (entities[1]!.position = at(3.5, 64, 0.5)), 200);
  expect(await collectItem(ctx, undefined, 8)).toMatchObject({ success: true });
  expect(moveTo).toHaveBeenCalledTimes(1);
});

it("does not try for one on the leaves, and takes the one on the ground", async () => {
  const { ctx } = setup({ 1: at(2.5, 68, 0.5), 2: at(4.5, 64, 0.5) }, [2]);
  expect(await collectItem(ctx, undefined, 8)).toMatchObject({ success: true });
  expect(moveTo.mock.calls.map((call) => (call[1] as At).x)).toEqual([4.5]);
});

it("leaves one alone for a while after no way led to it", async () => {
  const { ctx } = setup({ 1: at(2.5, 65, 0.5) });
  const bot = ctx.bot as unknown as { blockAt: () => { name: string } };
  bot.blockAt = () => ({ name: "dirt" });
  expect(await collectItem(ctx, undefined, 8)).toMatchObject({ success: false });
  expect(await collectItem(ctx, undefined, 8)).toMatchObject({ success: false });
  expect(moveTo).toHaveBeenCalledTimes(1);
});

/** The trunk's own drop lay a step inside a tree whose leaves hang one block over the ground. */
it("knocks away the low leaves between it and a drop, and only those", async () => {
  const { ctx, entities } = setup({ 1: at(3.5, 64, 0.5) });
  const leaves = new Set(["1,65,0", "2,65,0", "3,65,0", "2,65,2", "2,66,0"]);
  const bot = ctx.bot as unknown as Record<string, unknown>;
  bot.blockAt = ({ x, y, z }: At) => ({
    name: y < 64 ? "dirt" : leaves.has(`${x},${y},${z}`) ? "oak_leaves" : "air",
    position: { x, y, z },
  });
  bot.dig = async ({ position }: { position: At }) =>
    void leaves.delete(`${position.x},${position.y},${position.z}`);
  const items = (ctx.bot.inventory.items as unknown as () => unknown[])();
  moveTo.mockImplementation(async (_ctx: unknown, to: At) => {
    if (leaves.has("1,65,0") || leaves.has("2,65,0")) return fail("STUCK", "leaves", 10, true);
    delete entities[1];
    items.push({ name: "oak_log", count: 1 });
    return ok({ position: to, distance: 0 }, 10);
  });
  expect(await collectItem(ctx, undefined, 8)).toMatchObject({ success: true });
  expect([...leaves]).toEqual(["2,65,2", "2,66,0"]);
});
