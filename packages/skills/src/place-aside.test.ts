/** The server places no block where a body is. On Mineflayer's own physics, with a server that refuses just that. */
import { afterEach, expect, it, vi } from "vitest";
import type { Vec3 } from "vec3";
import { field, landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import type { SkillContext } from "./context.js";
import { placeBlock } from "./world.js";

let world: LandWorld | undefined;
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

it.each<[string, [number, number, number], [number, number, number]]>([
  ["on the wall it builds", [0.4, 65, 0.5], [0, 65, 0]],
  ["half in the next cell", [1.8, 64, 0.7], [2, 64, 0]],
])(
  "steps aside when it stands %s",
  async (_where, at, [x, y, z]) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    world = landWorld(
      field((bx, by, bz) =>
        by < 64
          ? "dirt"
          : by === 64 && bx <= 0 && bz >= 0 && (bx === 0 || bz === 0)
            ? "oak_planks"
            : "air",
      ),
      at,
    );
    const { bot } = world;
    const refused: Vec3[] = [];
    Object.assign(bot, {
      inventory: { slots: [], items: () => [{ name: "oak_planks", count: 9 }] },
      equip: async () => undefined,
      async placeBlock(support: { position: Vec3 }, face: Vec3) {
        const cell = support.position.plus(face);
        const p = bot.entity.position;
        const inside =
          Math.abs(p.x - cell.x - 0.5) < 0.8 &&
          Math.abs(p.z - cell.z - 0.5) < 0.8 &&
          p.y < cell.y + 1 &&
          p.y + 1.8 > cell.y;
        if (inside) {
          refused.push(cell);
          throw new Error("the block is still air");
        }
        world!.set(cell.x, cell.y, cell.z, "oak_planks");
      },
    });
    const ctx = { bot, body: { position: () => bot.entity.position } } as unknown as SkillContext;
    const result = await placeBlock(ctx, "oak_planks", { x, y, z });
    expect(refused).toEqual([]);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
  },
  30_000,
);

/** The walk "near" the doorstep ends a cell beside it: a citizen was refused its own door there 32 times. */
it.each([-1, 1])(
  "hangs a door from the doorstep, not from %i block beside it",
  async (aside) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    world = landWorld(
      field((x, y, z) => {
        const wall = z === 1 && y <= 67 && Math.abs(x) <= 2 && (x !== 0 || y === 64 || y === 67);
        return y < 64 ? "dirt" : wall || (y === 64 && z > 1) ? "oak_planks" : "air";
      }),
      [0.5 + aside, 64, 0.5],
    );
    const { bot } = world;
    let hungFrom: number | undefined;
    Object.assign(bot, {
      inventory: { slots: [], items: () => [{ name: "oak_door", count: 1 }] },
      equip: async () => undefined,
      async placeBlock(support: { position: Vec3 }, face: Vec3) {
        const cell = support.position.plus(face);
        hungFrom = bot.entity.position.x;
        world!.set(cell.x, cell.y, cell.z, "oak_door[facing=south,half=lower]");
        world!.set(cell.x, cell.y + 1, cell.z, "oak_door[facing=south,half=upper]");
      },
    });
    const ctx = { bot, body: { position: () => bot.entity.position } } as unknown as SkillContext;
    const purpose = { purpose: "shelter_blueprint", structureId: "door" } as const;
    const from = {
      cell: { x: 0, y: 64, z: 0 },
      accepts: (body: { x: number; z: number }) => Math.abs(body.x - 0.5) < 1.5 - body.z,
    };
    const result = await placeBlock(ctx, "oak_door", { x: 0, y: 65, z: 1 }, purpose, from);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(Math.abs(hungFrom! - 0.5)).toBeLessThan(0.5);
  },
  30_000,
);
