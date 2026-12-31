/**
 * Stairs dug through natural ground: down to a block that no path leads to (under grass and earth there is stone almost
 * everywhere), and up out of a hole that the citizen can no longer walk out of, its own diggings as a rule.
 */
import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import {
  attemptStepJump,
  closedIn,
  navigationBackend,
  stepToStandingCell,
} from "@civ/minecraft-adapter";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { digUnlessAborted } from "./dig-abort.js";
import { equipForBlock } from "./tools.js";

/** Only what the land is made of is dug: anything else may be somebody's work. */
const LAND = new Set([
  ...["dirt", "grass_block", "coarse_dirt", "rooted_dirt", "podzol", "mycelium", "mud", "clay"],
  ...["moss_block", "sand", "red_sand", "gravel", "sandstone", "red_sandstone", "stone"],
  ...["granite", "diorite", "andesite", "deepslate", "tuff", "calcite", "dripstone_block"],
]);
/** What a citizen closes a hole over itself with, best first. Stone comes out of the ground as cobblestone. */
export const COVERS = [
  "dirt",
  "coarse_dirt",
  "cobblestone",
  "cobbled_deepslate",
  "stone",
  "granite",
].concat(["diorite", "andesite", "tuff"]);
const FALLING = /^(red_)?sand$|^gravel$/;
const DANGER = /^(water|lava|bubble_column|fire|soul_fire|magma_block|powder_snow)$/;
const BUILT = /_planks$|_door$|_bed$|chest$|^farmland$|_fence/;
/** A body may get out by these, or it cannot be told. */
const WAY_OUT = /^(water|bubble_column|ladder|scaffolding)$|vine|_door$|_trapdoor$|_fence_gate$/;
const LOOSE = "loose ground is above";
const BUILT_NEAR = 4;
const SIDES = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;
const AROUND = [...SIDES.map(([x, z]) => [x, 0, z] as const), [0, 1, 0], [0, -1, 0]] as const;

type Side = readonly [number, number];

/** Reading and opening the ground, shared by both ways. */
export function ground(ctx: SkillContext, names: readonly string[] = []) {
  const { bot } = ctx;
  const at = (x: number, y: number, z: number): ReturnType<SkillContext["bot"]["blockAt"]> =>
    bot.blockAt(new Vec3Class(x, y, z));
  /** Open for a body: nothing there that stops or hurts it. */
  const open = (x: number, y: number, z: number) => {
    const block = at(x, y, z);
    return block?.boundingBox === "empty" && !DANGER.test(block.name);
  };
  const solid = (x: number, y: number, z: number) => {
    const block = at(x, y, z);
    return block?.boundingBox === "block" && !DANGER.test(block.name);
  };
  /** Why a cell cannot be opened, or nothing. */
  const refusal = ({ x, y, z }: Vec3): string | undefined => {
    const block = at(x, y, z);
    if (!block) return "the ground there is not loaded";
    for (const [ax, ay, az] of AROUND)
      if (DANGER.test(at(x + ax, y + ay, z + az)?.name ?? "")) return "water or lava";
    if (open(x, y, z)) return undefined;
    if (!LAND.has(block.name) && !names.includes(block.name)) return `${block.name} is there`;
    // One dug its hole under its own front door, which fell off.
    const holdsDoor = [[0, 0], ...SIDES].some(([dx, dz]) =>
      /_door$/.test(at(x + dx!, y + 1, z + dz!)?.name ?? ""),
    );
    if (holdsDoor) return "a door stands there";
    if (FALLING.test(at(x, y + 1, z)?.name ?? "")) return LOOSE;
    return ctx.authorizeGatherBlock && !ctx.authorizeGatherBlock({ x, y, z })
      ? "it is not yours"
      : undefined;
  };
  return {
    at,
    open,
    solid,
    refusal,
    feet: (): Vec3 => {
      const { x, y, z } = bot.entity.position;
      return { x: Math.floor(x), y: Math.floor(y + 0.01), z: Math.floor(z) };
    },
    /** Opens the cells in turn. Returns the first one that was one of `names`, or what went wrong. */
    async dig(cells: readonly Vec3[]): Promise<ActionResult<Vec3 | undefined>> {
      for (const cell of cells) {
        if (ctx.signal?.aborted) return cancelled();
        const block = at(cell.x, cell.y, cell.z);
        if (!block || block.boundingBox === "empty") continue;
        // Digging takes a while, and opens the ground: what was safe before the first cell need not be any more.
        const why = refusal(cell);
        if (why && why !== LOOSE)
          return fail("TARGET_UNREACHABLE", `Stopped digging: ${why}`, 0, true, {
            workComplete: false,
          });
        // Earth needs no tool; without one for stone the dig says so by what it yields.
        await equipForBlock(ctx, block.name);
        try {
          const dug = await digUnlessAborted(ctx, block);
          if (dug === "aborted") return cancelled();
          if (at(cell.x, cell.y, cell.z)?.name === block.name)
            return fail("TARGET_UNREACHABLE", `${block.name} did not break`, 0, true);
          if (dug === "done" && names.includes(block.name)) return ok(cell, 0);
        } catch (error) {
          return fail(
            "DIG_FAILED",
            error instanceof Error ? error.message : String(error),
            0,
            true,
          );
        }
      }
      return ok(undefined, 0);
    },
  };
}

const cancelled = () => fail("CANCELLED", "Digging cancelled", 0, false, { workComplete: false });

export async function digStairsTo(
  ctx: SkillContext,
  names: readonly string[],
  maxSteps = 14,
): Promise<ActionResult<{ name: string; position: Vec3; steps: number }>> {
  const started = Date.now();
  const { bot } = ctx;
  const { at, solid, feet, refusal, dig } = ground(ctx, names);
  const no = (error: string) =>
    fail("TARGET_UNREACHABLE", `No way down to ${names[0]}: ${error}`, Date.now() - started, true, {
      workComplete: false,
    });

  const top = feet();
  for (let dx = -BUILT_NEAR; dx <= BUILT_NEAR; dx += 1)
    for (let dz = -BUILT_NEAR; dz <= BUILT_NEAR; dz += 1)
      for (let dy = -2; dy <= 3; dy += 1)
        if (BUILT.test(at(top.x + dx, top.y + dy, top.z + dz)?.name ?? ""))
          return no("something is built here");

  /** The three cells to open for one step that way, from the top, or why it cannot be taken. */
  const step = (from: Vec3, [dx, dz]: Side): Vec3[] | string => {
    const [x, z] = [from.x + dx, from.z + dz];
    if (!solid(x, from.y - 2, z)) return "a hole is below";
    const cells = [1, 0, -1].map((dy) => ({ x, y: from.y + dy, z }));
    for (const cell of cells) {
      const why = refusal(cell);
      // The cell above is opened first, so only what lies over all three can come down.
      if (why && (cell === cells[0] || why !== LOOSE)) return why;
    }
    return cells;
  };

  let way: Side = SIDES[0];
  for (let steps = 1; steps <= maxSteps; steps += 1) {
    const from = feet();
    let cells: Vec3[] | undefined;
    let why = "";
    // Straight on for as long as it goes.
    for (const side of [way, ...SIDES.filter((s) => s !== way)]) {
      const found = step(from, side);
      if (typeof found === "string") {
        why ||= found;
        continue;
      }
      cells = found;
      way = side;
      break;
    }
    if (!cells) return no(why);
    const before = cells.map((cell) => at(cell.x, cell.y, cell.z)?.name ?? "");
    const dug = await dig(cells);
    if (!dug.success) return dug;
    if (dug.data) {
      const name = before[cells.indexOf(dug.data)]!;
      return ok({ name, position: dug.data, steps }, Date.now() - started);
    }
    const down = cells[2]!;
    await stepToStandingCell(bot, down, ctx.signal, { maxDrop: 1 });
    const landed = () => bot.entity.onGround && feet().y === down.y;
    // The walk ends as the body leaves the edge: the drop itself takes a few ticks more.
    for (let tick = 0; tick < 10 && !landed(); tick += 1) await bot.waitForTicks(1);
    if (ctx.signal?.aborted) return cancelled();
    if (!landed()) return no("the step was not taken");
  }
  return no(`none within ${maxSteps} blocks below`);
}

/** More room than this to walk in, or this far, and it is not a hole. */
const HOLE_CELLS = 150;
const HOLE_REACH = 10;

/**
 * The cells the citizen can walk to, nearest first, when that is only a hole it cannot leave: otherwise nothing.
 * Doubt (water, a ladder, a door, ground not loaded) means it is not one.
 */
export function holeAround(ctx: SkillContext): Vec3[] | undefined {
  if (!ctx.bot.entity?.position || typeof ctx.bot.blockAt !== "function") return undefined;
  const { at, open, solid, feet } = ground(ctx);
  const start = feet();
  if (!ctx.bot.entity.onGround || !solid(start.x, start.y - 1, start.z)) return undefined;
  const seen = new Set([`${start.x},${start.y},${start.z}`]);
  const cells = [start];
  for (let next = 0; next < cells.length; next += 1) {
    const cell = cells[next]!;
    for (const [dx, dz] of SIDES) {
      const [x, z] = [cell.x + dx, cell.z + dz];
      for (let y = cell.y + 2; y >= cell.y - 4; y -= 1) {
        const block = at(x, y, z);
        if (!block || WAY_OUT.test(block.name)) return undefined;
      }
      const up = open(cell.x, cell.y + 2, cell.z) ? 1 : 0;
      for (let y = cell.y + up; y >= cell.y - 3; y -= 1) {
        if (!open(x, y, z) || !open(x, y + 1, z)) {
          if (y <= cell.y) break;
          continue;
        }
        if (!solid(x, y - 1, z)) continue;
        const key = `${x},${y},${z}`;
        if (!seen.has(key)) {
          seen.add(key);
          cells.push({ x, y, z });
        }
        break;
      }
    }
    if (cells.length > HOLE_CELLS) return undefined;
    const { x, z } = cells[cells.length - 1]!;
    if (Math.max(Math.abs(x - start.x), Math.abs(z - start.z)) >= HOLE_REACH) return undefined;
  }
  return cells;
}

/** Digs steps up through natural ground until the citizen can walk away again. */
export async function climbOutOfHole(
  ctx: SkillContext,
  maxSteps = 24,
): Promise<ActionResult<{ steps: number }>> {
  const started = Date.now();
  const { bot } = ctx;
  const { at, solid, feet, refusal, dig } = ground(ctx);
  const no = (error: string) =>
    fail("TARGET_UNREACHABLE", error, Date.now() - started, true, { workComplete: false });
  // The lid it closed over itself may be cobblestone, which is not dug anywhere else: that may be somebody's wall.
  if (closedIn(bot)) {
    const { x, y, z } = feet();
    const lid = at(x, y + 2, z);
    const mayDig = !ctx.authorizeGatherBlock || ctx.authorizeGatherBlock({ x, y: y + 2, z });
    const falls = FALLING.test(at(x, y + 3, z)?.name ?? "");
    if (lid && COVERS.includes(lid.name) && !LAND.has(lid.name) && mayDig && !falls) {
      await equipForBlock(ctx, lid.name);
      if ((await digUnlessAborted(ctx, lid)) === "aborted") return cancelled();
    }
  }
  let way: Side = SIDES[0];
  let missed = 0;
  for (let steps = 0; steps <= maxSteps; steps += 1) {
    const cells = holeAround(ctx);
    if (!cells) return ok({ steps }, Date.now() - started);
    let found: { from: Vec3; to: Vec3; cells: Vec3[] } | undefined;
    let why = "";
    search: for (const from of cells)
      for (const side of [way, ...SIDES.filter((s) => s !== way)]) {
        const to = { x: from.x + side[0], y: from.y + 1, z: from.z + side[1] };
        if (!solid(to.x, from.y, to.z)) continue;
        // Over its own head first, then the two cells it goes into.
        const opened = [{ ...from, y: from.y + 2 }, { ...to, y: to.y + 1 }, to];
        const no = opened.map(refusal).find((r, i) => r && (i < 2 || r !== LOOSE));
        if (no) {
          why ||= no;
          continue;
        }
        if (cells.some((c) => c.x === to.x && c.y === to.y && c.z === to.z)) continue;
        found = { from, to, cells: opened };
        way = side;
        break search;
      }
    if (!found) return no(why || "there is no ground beside it to cut a step into");
    const { from, to } = found;
    const here = feet();
    if (here.x !== from.x || here.y !== from.y || here.z !== from.z) {
      await navigationBackend().navigateToPosition(
        bot,
        { x: from.x + 0.5, y: from.y, z: from.z + 0.5 },
        { range: 1, timeoutMs: 6_000, signal: ctx.signal },
      );
      await stepToStandingCell(bot, from, ctx.signal, { maxDrop: 1 });
    }
    const dug = await dig(found.cells);
    if (!dug.success) return dug;
    for (let tries = 0; tries < 3 && feet().y < to.y && !ctx.signal?.aborted; tries += 1)
      await attemptStepJump(bot, to, ctx.signal);
    if (ctx.signal?.aborted) return cancelled();
    // A body pushed or off its cell looks again from where it is now.
    if (feet().y < to.y && (missed += 1) > 3) return no("the step up was not taken");
  }
  return no(`still in it after ${maxSteps} steps`);
}
