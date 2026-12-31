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
