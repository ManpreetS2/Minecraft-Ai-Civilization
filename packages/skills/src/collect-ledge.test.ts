/**
 * #115: a citizen on a ledge 5 blocks above the trees. Navigation refuses the drop (the hazard
 * guards stay as they are), so gathering must give the trip up instead of trying log after log.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { fail, LOG_BLOCK_NAMES, type Vec3 } from "@civ/shared";
import { collectResource } from "./collect.js";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

/** Plateau for x <= 2 with its floor `height` blocks above the low ground (feet at y=64). */
function ledge(options: {
  height: number;
  low: Array<{ x: number; z: number }>;
  high?: Array<{ x: number; z: number }>;
  /** One-block steps from the plateau down to the low ground. */
  stairs?: boolean;
}) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const top = 64 + options.height;
  const fx = createMineflayerCraftFixture({ start: { x: 2.5, y: top, z: 0.5 } });
  for (let x = -30; x <= 2; x += 1)
    for (let z = -20; z <= 20; z += 1)
      for (let y = 64; y < top; y += 1) fx.world.set(`${x},${y},${z}`, "dirt");
  for (let step = 1; options.stairs && step < options.height; step += 1)
    for (let y = 64; y < top - step; y += 1) fx.world.set(`${2 + step},${y},0`, "dirt");
  const trunk = (x: number, z: number, base: number, logs: number) => {
    for (let h = 0; h < logs; h += 1) fx.world.set(`${x},${base + h},${z}`, "oak_log");
  };
  for (const tree of options.low) trunk(tree.x, tree.z, 64, 4);
  // One log only: this fixture's drops never fall once a lower log is gone.
  for (const tree of options.high ?? []) trunk(tree.x, tree.z, top, 1);

  const refused: Vec3[] = [];
  const refuse = (target: Vec3) => {
    refused.push(target);
    return Promise.resolve(
      fail("HAZARD_BLOCKED", "path included an unverified fall or hazard cell", 1, false),
    );
  };
  // Arrive exactly: the fixture's own mock stops short of an already centred drop.
  const walk = (target: Vec3) => {
    if (target.x > 2.9) return refuse(target);
    Object.assign(fx.bot.entity.position, { x: target.x, z: target.z });
    return fx.nav.navigateNear(
      fx.ctx.bot,
      { x: target.x - 0.5, y: target.y, z: target.z - 0.5 },
      1,
    );
  };
  const nav: NavigationBackend = {
    ...fx.nav,
    navigateToInteractWithBlock: (bot, block, opts) =>
      block.x > 2 ? refuse(block) : fx.nav.navigateToInteractWithBlock(bot, block, opts),
    navigateToPosition: (_bot, target) => walk(target),
    navigateNear: (_bot, target) => walk(target),
  };
  setNavigationBackend(nav);
  const marked = new Set<string>();
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
  Object.assign(fx.ctx.body, {
    unreachable: {
      has: (p: Vec3) => marked.has(key(p)),
      mark: (p: Vec3) => marked.add(key(p)),
      markEscalating: (p: Vec3) => marked.add(key(p)),
    },
  });
  const gather = () =>
    collectResource(fx.ctx, LOG_BLOCK_NAMES, 1, 48, undefined, { dropWaitMs: 50 });
  return { fx, refused, gather };
}

const grove = [
  { x: 8, z: -2 },
  { x: 9, z: 0 },
  { x: 8, z: 2 },
];

describe("wood below a ledge", () => {
  it.each([4, 5])("gives up the trip once when the trees are %i blocks below", async (height) => {
    const { fx, refused, gather } = ledge({ height, low: grove });
    const first = await gather();
    expect(first).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    expect(refused).toHaveLength(1);
    const second = await gather();
    // Still the ledge refusal: "no block found" would send gatherWood off wandering.
    expect(second).toMatchObject({ success: false, code: "HAZARD_BLOCKED" });
    if (!second.success) expect(second.error).toContain("no safe way down");
    expect(refused).toHaveLength(1);
    expect(fx.stats.digs).toEqual([]);
  });

  it("tries the same trees again once the citizen is down there", async () => {
    const { fx, gather } = ledge({ height: 5, low: grove });
    await gather();
    Object.assign(fx.bot.entity.position, { x: 6.5, y: 64, z: 0.5 });
    // Down here the walk succeeds.
    setNavigationBackend(fx.nav);
    const result = await gather();
    expect(result.success).toBe(true);
    expect(fx.count("oak_log")).toBe(1);
  });

  it("finds a tree on the ledge past more held logs than one search returns", async () => {
    const low = [...grove, { x: 9, z: -4 }, { x: 9, z: 4 }, { x: 10, z: -2 }];
    const { fx, gather } = ledge({ height: 5, low, high: [{ x: -20, z: 0 }] });
    expect((await gather()).success).toBe(true);
    expect(fx.count("oak_log")).toBe(1);
  });

  it("tries a held log again after a while, in case the route search missed a way", async () => {
    const { refused, gather } = ledge({ height: 5, low: grove });
    await gather();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60_000);
    await gather();
    expect(refused).toHaveLength(2);
  });

  it("still gathers from a tree on the ledge", async () => {
    const { fx, refused, gather } = ledge({ height: 5, low: grove, high: [{ x: -15, z: 0 }] });
    const result = await gather();
    expect(result.success).toBe(true);
    expect(fx.count("oak_log")).toBe(1);
    expect(refused).toHaveLength(1);
  });

  it("does not dig a log below the ledge that it can reach but not walk to", async () => {
    const { fx, gather } = ledge({ height: 5, low: [{ x: 3, z: 0 }] });
    const result = await gather();
    expect(result.success).toBe(false);
    expect(fx.stats.digs).toEqual([]);
  });

  it("does not write off trees that are only downhill", async () => {
    const { refused, gather } = ledge({ height: 5, low: grove, stairs: true });
    await gather();
    expect(refused.length).toBeGreaterThan(1);
  });

  it("does not judge a tree too far off for the route search", async () => {
    const { refused, gather } = ledge({
      height: 5,
      low: [
        { x: 40, z: 0 },
        { x: 40, z: 2 },
      ],
    });
    await gather();
    expect(refused.length).toBeGreaterThan(1);
  });

  it("does not write off trees across water", async () => {
    const { fx, refused, gather } = ledge({ height: 5, low: grove, stairs: true });
    // Two deep, so there is no floor to wade on.
    for (let z = -30; z <= 30; z += 1)
      for (const y of [62, 63]) fx.world.set(`7,${y},${z}`, "water");
    await gather();
    expect(refused.length).toBeGreaterThan(1);
  });

  it("still tries the other trees when the citizen is on the same ground", async () => {
    const { refused, gather } = ledge({ height: 0, low: grove });
    await gather();
    expect(refused.length).toBeGreaterThan(1);
  });
});
