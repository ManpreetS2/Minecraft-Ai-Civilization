/**
 * The one-block hazard retreat and side-step held the key for a fixed eight ticks, about 1.6 blocks,
 * so they could leave the cell that had been checked. Run here on Mineflayer's own movement physics.
 */
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { retreatFromHazard } from "./hazard-nav.js";
import { MineflayerPathfinderBackend } from "./navigation.js";
import { stepToStandingCell } from "./obstacle-detour.js";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const { Physics, PlayerState } = require("prismarine-physics");
const data = require("minecraft-data")("1.21.4");
const Block = require("prismarine-block")("1.21.4");

/** Flat ground with its surface at y=64, plus `cells` as "x,y,z" overrides. */
function body(cells: Record<string, string>, x: number) {
  const blockAt = (p: Vec3) => {
    const at = p.floored();
    const name = cells[`${at.x},${at.y},${at.z}`] ?? (at.y < 64 ? "stone" : "air");
    const block = Block.fromStateId(data.blocksByName[name].defaultState, 1);
    block.position = at;
    return block;
  };
  const world = { getBlock: blockAt };
  const physics = Physics(data, world);
  const control: Record<string, boolean> = Object.fromEntries(
    ["forward", "back", "left", "right", "jump", "sprint", "sneak"].map((key) => [key, false]),
  );
  const bot = {
    entity: {
      position: new Vec3(x, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      yaw: 0,
      pitch: 0,
      effects: {},
      attributes: {},
    },
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    version: "1.21.4",
    inventory: { slots: [] },
    blockAt,
    setControlState: (key: string, on: boolean) => {
      control[key] = on;
    },
    clearControlStates: () => {
      for (const key of Object.keys(control)) control[key] = false;
    },
    async lookAt(target: Vec3) {
      const d = target.minus(bot.entity.position);
      bot.entity.yaw = Math.atan2(-d.x, -d.z);
    },
    async waitForTicks(ticks: number) {
      for (let i = 0; i < ticks; i += 1) {
        physics.simulatePlayer(new PlayerState(bot, control), world).apply(bot);
      }
    },
  };
  return { bot: bot as unknown as Bot, settle: () => bot.waitForTicks(20) };
}

const STARTS = [0.05, 0.3, 0.5, 0.7, 0.95];

describe("a one-block step ends on the block that was checked", () => {
  it.each(STARTS)("hazard retreat starting at x=%s", async (x) => {
    const { bot, settle } = body({}, x);
    const result = await retreatFromHazard(bot, { dx: 1, dz: 0 });
    await settle();
    expect(result.success).toBe(true);
    expect(Math.floor(bot.entity.position.x)).toBe(-1);
  });

  it.each(STARTS)("side-step starting at x=%s", async (x) => {
    const { bot, settle } = body({}, x);
    const result = await stepToStandingCell(bot, { x: -1, y: 64, z: 0 });
    await settle();
    expect(result.moved).toBe(true);
    expect(Math.floor(bot.entity.position.x)).toBe(-1);
  });

  it("keeps its eight ticks when the clock jumps under load", async () => {
    const { bot, settle } = body({}, 0.95);
    // Every look at the clock is a second later than the last one.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    const result = await retreatFromHazard(bot, { dx: 1, dz: 0 });
    clock.mockRestore();
    await settle();
    expect(result.success).toBe(true);
    expect(Math.floor(bot.entity.position.x)).toBe(-1);
  });

  // The body is 0.6 wide: it is out of the liquid only with its centre 0.3 or more inside the block.
  it.each(["lava", "water"].flatMap((liquid) => STARTS.map((x) => [liquid, x] as const)))(
    "gets its whole body out of one block of %s from x=%s",
    async (liquid, x) => {
      const { bot, settle } = body({ "0,64,0": liquid }, x);
      const result = await retreatFromHazard(bot, { dx: 1, dz: 0 });
      await settle();
      expect(result.success).toBe(true);
      expect(bot.entity.position.x).toBeLessThanOrEqual(-0.3);
      expect(bot.entity.position.x).toBeGreaterThanOrEqual(-0.7);
    },
  );

  it.each(STARTS)("leaves the whole body on the dry block from x=%s", async (x) => {
    const { bot, settle } = body({ "0,64,0": "fire" }, x);
    await retreatFromHazard(bot, { dx: 1, dz: 0 });
    await settle();
    expect(bot.entity.position.x).toBeLessThanOrEqual(-0.3);
    expect(bot.entity.position.x).toBeGreaterThanOrEqual(-0.7);
  });

  it("does not carry on over a drop behind the checked cell", async () => {
    const hole: Record<string, string> = {};
    for (let y = 60; y < 64; y += 1) hole[`-2,${y},0`] = "air";
    const { bot, settle } = body(hole, 0.05);
    await retreatFromHazard(bot, { dx: 1, dz: 0 });
    await settle();
    expect(bot.entity.position.y).toBe(64);
  });
});

describe("stepping onto a drop in a neighbouring cell", () => {
  const step = async (
    cells: Record<string, string>,
    cell: { x: number; y: number; z: number },
    x = 0.95,
  ) => {
    const { bot, settle } = body(cells, x);
    const moved = await new MineflayerPathfinderBackend().stepIntoCell(bot, cell);
    await settle();
    const { x: px, y: py, z: pz } = bot.entity.position;
    return { moved, at: [Math.floor(px), Math.floor(py), Math.floor(pz)] };
  };

  it("ends in that cell, straight or diagonal", async () => {
    expect(await step({}, { x: -1, y: 64, z: 0 })).toEqual({ moved: true, at: [-1, 64, 0] });
    expect(await step({}, { x: -1, y: 64, z: 1 })).toEqual({ moved: true, at: [-1, 64, 1] });
  });

  it("does not move for a drop in water or lava, over an edge, past a hazard or two cells off", async () => {
    const stay = { moved: false, at: [0, 64, 0] };
    const west = { x: -1, y: 64, z: 0 };
    for (const liquid of ["water", "lava"])
      expect(await step({ "-1,64,0": liquid }, west)).toEqual(stay);
    expect(await step({ "-1,63,0": "air", "-1,62,0": "air" }, west)).toEqual(stay);
    expect(await step({ "-1,64,0": "lava" }, { x: -1, y: 64, z: 1 })).toEqual(stay);
    expect(await step({}, { x: -1, y: 63, z: 0 })).toEqual(stay);
    expect(await step({}, { x: -2, y: 64, z: 0 })).toEqual(stay);
  });
});

it("ends a step at once when the game stops ticking, as after a disconnect", async () => {
  const { bot } = body({}, 0.95);
  const held: Record<string, boolean> = {};
  const wait = vi.fn(async () => {
    throw new Error("Timeout waiting for 1 ticks after 5050ms");
  });
  Object.assign(bot, {
    waitForTicks: wait,
    setControlState: (key: string, on: boolean) => (held[key] = on),
  });
  const result = await stepToStandingCell(bot, { x: -1, y: 64, z: 0 });
  expect(wait).toHaveBeenCalledTimes(1);
  expect(result.moved).toBe(false);
  expect(held.forward).toBe(false);
});
