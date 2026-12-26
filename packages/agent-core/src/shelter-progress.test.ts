/** "54 of 45 planned blocks in place": progress counts what has to be placed, by the same rule as the total. */
import { describe, expect, it } from "vitest";
import { Vec3 as Vec3Class } from "vec3";
import {
  BASIC_SHELTER_ID,
  concreteBlock,
  doorPropertiesForEntrance,
  expandBlueprint,
  getBlueprint,
  worldPosition,
} from "@civ/minecraft-knowledge";
import { createBuildSession, revalidateSession, type SkillContext } from "@civ/skills";
import type { Vec3 } from "@civ/shared";
import { applyWorldReconcileToSession } from "./build-structure.js";

const origin = { x: 10, y: 64, z: 10 };

/** A session on solid ground, with the first `built` planned blocks standing. */
function shelter(built: number) {
  const session = createBuildSession({
    blueprintId: BASIC_SHELTER_ID,
    structureType: "BASIC_SHELTER",
    facing: "south",
    origin,
    extras: ["chest", "crafting_table"],
  });
  const world = new Map<string, string>();
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
  const expanded = expandBlueprint(
    getBlueprint(BASIC_SHELTER_ID)!,
    session.materials,
    session.facing,
    session.extras,
  );
  for (const block of expanded.blocks) {
    const at = worldPosition(
      origin,
      block.dx,
      block.dy,
      block.dz,
      expanded.blueprint.footprint,
      session.facing,
    );
    if (block.skipIfSolid) world.set(key(at), "stone");
    else if (built-- > 0) world.set(key(at), concreteBlock(block, expanded.materials));
  }
  const at = (p: Vec3) => world.get(key(p)) ?? "air";
  const ctx = {
    bot: { blockAt: (p: Vec3Class) => ({ name: at(p) }) },
  } as unknown as SkillContext;
  return { session, ctx, at };
}

describe("shelter progress", () => {
  it("does not count the ground the shelter stands on", () => {
    const { session, ctx } = shelter(0);
    revalidateSession(ctx, session);
    expect(session.placed).toBe(0);
  });

  it("is the total, by either count, when every block stands", () => {
    const { session, ctx, at } = shelter(Infinity);
    const { total } = session;
    revalidateSession(ctx, session);
    expect([session.placed, session.total]).toEqual([total, total]);
    applyWorldReconcileToSession(session, origin, "south", at, (p) => ({
      ...doorPropertiesForEntrance("south"),
      half: at({ ...p, y: p.y - 1 }).endsWith("_door") ? "upper" : "lower",
    }));
    expect([session.placed, session.total]).toEqual([total, total]);
  });
});
