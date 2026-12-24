import { afterEach, describe, expect, it } from "vitest";
import { ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { Vec3 } from "vec3";
import type { SkillContext } from "./context.js";
import { gatherWool } from "./wool.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

/** Sheep on a meadow, each given as its distance and its wool byte. One hit fells a sheep. */
function meadow(sheep: Array<{ x: number; wool?: number; lamb?: boolean }>) {
  const self = new Vec3(0, 64, 0);
  const wool: string[] = [];
  const felled: number[] = [];
  const entities = Object.fromEntries(
    sheep.map(({ x, wool: byte, lamb }, i) => {
      const metadata: unknown[] = [];
      metadata[16] = lamb;
      metadata[17] = byte;
      return [i + 1, { id: i + 1, name: "sheep", position: new Vec3(x, 64, 0), metadata }];
    }),
  );
  const go = async (_bot: unknown, to: { x: number; z: number }) => {
    self.set(to.x - 1, 64, to.z);
    return ok({ position: self, distance: 0 }, 0);
  };
  setNavigationBackend({
    navigateNear: go,
    navigateToPosition: go,
    navigateToInteractWithBlock: go,
  } as unknown as NavigationBackend);
  const items = () => wool.map((name) => ({ name, count: 1, type: 1 }));
  const bot = {
    entity: { position: self },
    entities,
    inventory: {
      items,
      get slots() {
        return [...Array<null>(9).fill(null), ...items()];
      },
    },
    blockAt: (p: Vec3) => ({
      name: p.y < 64 ? "dirt" : "air",
      boundingBox: p.y < 64 ? "block" : "empty",
      position: p,
    }),
    lookAt: async () => undefined,
    attack: ({ id }: { id: number }) => {
      const colour = sheep[id - 1]!.wool ?? 0;
      delete entities[id];
      felled.push(id);
      if (!(colour & 16)) wool.push(colour === 15 ? "black_wool" : "white_wool");
    },
  };
  const ctx = {
    bot,
    body: {
      position: () => self,
      nearbyPlayers: () => [],
      nearbyEntities: (reach: number) =>
        Object.values(entities)
          .map((e) => ({
            ...e,
            type: "animal",
            hostile: false,
            distance: self.distanceTo(e.position),
          }))
          .filter((e) => e.distance <= reach),
      unreachable: { has: () => false, mark: () => undefined },
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    },
  } as unknown as SkillContext;
  return { ctx, felled };
}

describe("gathering wool", () => {
  it("takes three sheep of the colour asked for, and no other, shorn or young one", async () => {
    const { ctx, felled } = meadow([
      { x: 3, wool: 15 },
      { x: 4, wool: 16 },
      { x: 5, lamb: true },
      { x: 6 },
      { x: 8, wool: 0 },
      { x: 10 },
      { x: 12 },
    ]);
    const result = await gatherWool(ctx, "white_wool", 3);
    expect(result).toMatchObject({ success: true, data: { item: "white_wool", count: 3 } });
    expect(felled).toEqual([4, 5, 6]);
  }, 20_000);

  it("says how much it has when the sheep run out", async () => {
    const { ctx } = meadow([{ x: 3, wool: 15 }]);
    expect(await gatherWool(ctx, "black_wool", 3)).toMatchObject({
      success: false,
      error: "3 black_wool needed and 1 held; no more sheep with black_wool within reach",
    });
  }, 20_000);
});
