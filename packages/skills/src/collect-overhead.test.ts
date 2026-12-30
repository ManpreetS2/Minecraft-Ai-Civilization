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

it.each<[string, [number, number, number], boolean]>([
  ["overhead and in reach", [0, 67, 0], false],
  ["overhead but too high", [0, 71, 0], true],
  ["beside the feet", [1, 64, 0], true],
  ["in reach but to the side", [3, 66, 0], true],
])("walks to a log only when that gets it nearer: %s", async (_where, [x, y, z], walks) => {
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
  if (!walks) expect(fx.stats.digs).toHaveLength(1);
});
