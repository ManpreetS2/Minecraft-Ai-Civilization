/** A citizen's own small shelter, as planned: walked into and out of on Mineflayer's own physics, door and all. */
import { afterEach, expect, it, vi } from "vitest";
import { worldPosition } from "@civ/minecraft-knowledge";
import { closedIn } from "@civ/minecraft-adapter";
import { landWorld, type LandWorld } from "@civ/minecraft-adapter/testing/land";
import {
  createBuildSession,
  enterBuiltShelter,
  expandedFromSession,
  validateBuiltStructure,
} from "./blueprint-build.js";
import type { SkillContext } from "./context.js";

let world: LandWorld | undefined;
afterEach(() => {
  world?.close();
  vi.restoreAllMocks();
});

const ORIGIN = { x: -28, y: 64, z: 7 };

it.each(["south", "north", "east", "west"] as const)(
  "can be entered and left, door to the %s",
  async (facing) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = createBuildSession({
      blueprintId: "basic_shelter_v1",
      facing,
      origin: ORIGIN,
      extras: ["chest", "crafting_table"],
    });
    const plan = expandedFromSession(session);
    const at = (b: { dx: number; dy: number; dz: number }) =>
      worldPosition(ORIGIN, b.dx, b.dy, b.dz, plan.blueprint.footprint, facing);
    const house = new Map<string, string>();
    const outside = at({ ...plan.entranceLocal, dy: 0, dz: -1 });
    const door = at(plan.entranceLocal);
    const into =
      door.x > outside.x
        ? "east"
        : door.x < outside.x
          ? "west"
          : door.z > outside.z
            ? "south"
            : "north";
    for (const block of plan.blocks) {
      const { x, y, z } = at(block);
      house.set(
        `${x},${y},${z}`,
        block.role === "door"
          ? `oak_door[facing=${into},half=${block.dy === 1 ? "lower" : "upper"},open=false]`
          : block.role === "chest" || block.role === "crafting_table"
            ? block.role
            : "oak_planks",
      );
    }
    world = landWorld(
      (x, y, z) => house.get(`${x},${y},${z}`) ?? (y < 64 ? "dirt" : "air"),
      [outside.x + 0.5, 64, outside.z + 0.5],
    );
    const { bot } = world;
    const ctx = { bot, body: { position: () => bot.entity.position } } as unknown as SkillContext;
    const result = await validateBuiltStructure(ctx, session);
    // Nothing is held, so nothing can be put in the chest: the walk is what is tested.
    expect(result.failures).toEqual(["WORKSTATION_UNREACHABLE"]);
    expect(result).toMatchObject({ entered: true, exited: true });

    // Later, from further off: in, with the door shut behind it, and no mob gets at it there.
    const far = at({ dx: plan.entranceLocal.dx - 1, dy: 0, dz: -7 });
    world.teleport(far.x + 0.5, 64, far.z + 0.5);
    expect(closedIn(bot)).toBe(false);
    const home = await enterBuiltShelter(ctx, session);
    expect(home, JSON.stringify(home)).toMatchObject({ success: true, data: { doorShut: true } });
    expect(closedIn(bot)).toBe(true);
    expect(await enterBuiltShelter(ctx, session)).toMatchObject({ success: true });
  },
  60_000,
);
