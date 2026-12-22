/** Doors update late on a server, and a door faces the way its placer looks. */
import { afterEach, describe, expect, it } from "vitest";
import { fail, ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { BASIC_SHELTER_ID } from "@civ/minecraft-knowledge";
import { Vec3 } from "vec3";
import { advanceBlueprintBuild, createBuildSession } from "./blueprint-build.js";
import { openDoor } from "./doors.js";
import { closeDoor } from "./library.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

/** A shelter at (2,64,2), finished up to the door; the doorway is (4,65,2). */
function atTheDoorway(start: { x: number; y: number; z: number }) {
  const fx = createMineflayerCraftFixture({
    start,
    inventory: [{ name: "oak_door", count: 1 }],
  });
  setNavigationBackend(fx.nav as NavigationBackend);
  for (let x = 2; x < 6; x++)
    for (let z = 2; z < 5; z++) {
      fx.world.set(`${x},64,${z}`, "oak_planks");
      const wall = x === 2 || x === 5 || z === 2 || z === 4;
      if (wall && !(x === 4 && z === 2))
        for (const y of [65, 66]) fx.world.set(`${x},${y},${z}`, "oak_planks");
    }
  const session = createBuildSession({
    blueprintId: BASIC_SHELTER_ID,
    origin: { x: 2, y: 64, z: 2 },
    extras: [],
  });
  session.stage = "DOOR_ACCESS";
  return { fx, session };
}

const doorway = { x: 4, y: 65, z: 2 };
const facing = (fx: ReturnType<typeof createMineflayerCraftFixture>) =>
  (fx.bot.blockAt(new Vec3(4, 65, 2)).getProperties() as { facing?: string }).facing;

describe("hanging a door", () => {
  it("does not place it when it cannot get outside the entrance", async () => {
    const { fx, session } = atTheDoorway({ x: 4.5, y: 65, z: 3.5 });
    fx.nav.navigateNear = async () => fail("PATH_BLOCKED", "no way out", 1, true);
    const result = await advanceBlueprintBuild(fx.ctx, session, { maxPlacements: 1 });
    expect(result.success).toBe(false);
    expect(fx.stats.placed).toEqual([]);
  });

  it("places it from outside even if the placing walk would end inside", async () => {
    const { fx, session } = atTheDoorway({ x: 4.5, y: 64, z: 0.5 });
    fx.nav.navigateToPlaceBlock = async () => {
      Object.assign(fx.bot.entity.position, { x: 4.5, y: 65, z: 3.5 });
      return ok({ position: fx.bot.entity.position, distance: 1 }, 1);
    };
    const result = await advanceBlueprintBuild(fx.ctx, session, { maxPlacements: 1 });
    expect(result.success).toBe(true);
    expect(facing(fx)).toBe("south");
  });

  it("waits for the door to open and to close", async () => {
    const { fx, session } = atTheDoorway({ x: 4.5, y: 64, z: 0.5 });
    await advanceBlueprintBuild(fx.ctx, session, { maxPlacements: 1 });
    const isOpen = () =>
      (fx.bot.blockAt(new Vec3(4, 65, 2)).getProperties() as { open: boolean }).open;
    const opened = await openDoor(fx.ctx, doorway);
    expect(opened.success && opened.data.opened).toBe(true);
    expect(isOpen()).toBe(true);
    const closed = await closeDoor(fx.ctx, doorway);
    expect(closed.success).toBe(true);
    expect(isOpen()).toBe(false);
  });
});
