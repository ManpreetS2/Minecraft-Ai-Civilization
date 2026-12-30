/** On a real server each log up a trunk took half a minute: the walk to it ran until its time was up. */
import { afterEach, expect, it, vi } from "vitest";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { LOG_BLOCK_NAMES, type Vec3 } from "@civ/shared";
import { collectResource } from "./collect.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

it.each<[string, [number, number, number], boolean, number]>([
  ["overhead and in reach", [0, 67, 0], false, 1],
  ["overhead but too high", [0, 71, 0], false, 0],
  ["beside the feet", [1, 64, 0], true, 1],
  ["in reach but to the side", [3, 66, 0], true, 1],
])("walks to a log only when that gets it nearer: %s", async (_where, [x, y, z], walks, digs) => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 } });
  fx.world.set(`${x},${y},${z}`, "oak_log");
  const walked: Vec3[] = [];
  const nav: NavigationBackend = {
    ...fx.nav,
    navigateToInteractWithBlock: (bot, block, opts) => {
      walked.push(block);
      return fx.nav.navigateToInteractWithBlock(bot, block, opts);
    },
  };
  setNavigationBackend(nav);
  await collectResource(fx.ctx, LOG_BLOCK_NAMES, 1, 48, undefined, { dropWaitMs: 50 });
  expect(walked).toHaveLength(walks ? 1 : 0);
  expect(fx.stats.digs).toHaveLength(digs);
});

/** A body beside a trunk whose lower logs are gone, and what is under the last log. */
async function lastLog(under: string | undefined) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 } });
  fx.world.set("1,67,0", "oak_log");
  if (under) fx.world.set("1,66,0", under);
  setNavigationBackend(fx.nav);
  await collectResource(fx.ctx, LOG_BLOCK_NAMES, 1, 48, undefined, { dropWaitMs: 50 });
  return fx;
}

it("clears the leaves that would hold the log up", async () => {
  const fx = await lastLog("oak_leaves");
  expect(fx.stats.digs).toEqual(["oak_leaves", "oak_log"]);
});

it("takes the lower log of a trunk first", async () => {
  const fx = await lastLog("oak_log");
  expect(fx.world.get("1,67,0")).toBe("oak_log");
  expect(fx.world.has("1,66,0") && fx.world.get("1,66,0") !== "air").toBe(false);
});
