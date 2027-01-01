/** Down out of a tree. A citizen stood on one with half a heart for 11 minutes: every way off was a fall. */
import { stepToStandingCell } from "@civ/minecraft-adapter";
import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import type { SkillContext } from "./context.js";
import { ground } from "./dig-stairs.js";
import { toMiddle } from "./take-cover.js";

const LEAVES = /_leaves$/;
const TREE = /_leaves$|_log$|^mangrove_roots$/;
/** A fall of three blocks does not hurt. */
const SAFE_FALL = 3;
const NEAR = 4;
const MAX_HEIGHT = 32;
const MAX_LOOKED = 600;
const MAX_STEPS = 24;
const MAX_MISSED = 3;
const SIDES = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;

type Step = { to: Vec3; dig: Vec3[] };
const keyOf = ({ x, y, z }: Vec3) => `${x},${y},${z}`;

/**
 * The first step of the cheapest way down: along the crown, through its leaves, and down where every drop is short,
 * which under a high crown is the trunk alone.
 */
function nextStep(ctx: SkillContext, start: Vec3, names: readonly string[]): Step | undefined {
  const { at, open, solid, refusal } = ground(ctx, names);
  const isTree = ({ x, y, z }: Vec3) => TREE.test(at(x, y, z)?.name ?? "");
  /** What it takes to open a cell: nothing for air, little for leaves, or undefined. */
  const cost = (cell: Vec3) => {
    if (open(cell.x, cell.y, cell.z)) return 0;
    if (!isTree(cell) || refusal(cell)) return undefined;
    return LEAVES.test(at(cell.x, cell.y, cell.z)!.name) ? 1 : 6;
  };
  const reach = (from: Vec3): Array<Step & { cost: number }> => {
    const steps: Array<Step & { cost: number }> = [];
    const add = (to: Vec3, cells: Vec3[]) => {
      const costs = cells.map(cost);
      if (costs.some((c) => c === undefined)) return;
      // The body goes through the opened cells, and falls no farther than is safe.
      let floor = to.y;
      while (floor > to.y - SAFE_FALL - 1 && !solid(to.x, floor - 1, to.z)) floor -= 1;
      if (from.y - floor > SAFE_FALL || !solid(to.x, floor - 1, to.z)) return;
      steps.push({
        to: { ...to, y: floor },
        dig: cells.filter((_, n) => costs[n]! > 0),
        cost: 1 + costs.reduce<number>((sum, c) => sum + c!, 0),
      });
    };
    const below = { ...from, y: from.y - 1 };
    add(below, [below]);
    for (const [x, z] of SIDES) {
      const to = { x: from.x + x, y: from.y, z: from.z + z };
      if (Math.max(Math.abs(to.x - start.x), Math.abs(to.z - start.z)) > NEAR) continue;
      add(to, [{ ...to, y: to.y + 1 }, to]);
    }
    return steps;
  };
  const best = new Map([[keyOf(start), 0]]);
  const queue: Array<{ at: Vec3; cost: number; first?: Step }> = [{ at: start, cost: 0 }];
  for (let looked = 0; queue.length && looked < MAX_LOOKED; looked += 1) {
    queue.sort((a, b) => a.cost - b.cost);
    const here = queue.shift()!;
    if (here.first && !isTree({ ...here.at, y: here.at.y - 1 })) return here.first;
    for (const step of reach(here.at)) {
      const total = here.cost + step.cost;
      if (total >= (best.get(keyOf(step.to)) ?? Infinity)) continue;
      best.set(keyOf(step.to), total);
      queue.push({ at: step.to, cost: total, first: here.first ?? step });
    }
  }
  return undefined;
}

/** The body stands on a tree, higher over the ground than it can drop unhurt. */
export function isUpATree(ctx: SkillContext): boolean {
  if (!ctx.bot.entity?.position || typeof ctx.bot.blockAt !== "function") return false;
  const { at, open, feet } = ground(ctx);
  const { x, y, z } = feet();
  if (!TREE.test(at(x, y - 1, z)?.name ?? "")) return false;
  let leaves = false;
  for (let dx = -2; dx <= 2; dx += 1)
    for (let dz = -2; dz <= 2; dz += 1)
      for (let dy = -3; dy <= 2; dy += 1)
        leaves ||= LEAVES.test(at(x + dx, y + dy, z + dz)?.name ?? "");
  // Logs without leaves may be a wall or a roof.
  if (!leaves) return false;
  let down = y - 1;
  while (
    y - down <= MAX_HEIGHT &&
    (open(x, down, z) || TREE.test(at(x, down, z)?.name ?? "")) &&
    at(x, down, z)
  )
    down -= 1;
  return y - (down + 1) > SAFE_FALL;
}

/** Down through the tree, or through its crown to the trunk and down that, where every drop is short. */
export async function climbDownTree(ctx: SkillContext): Promise<ActionResult<{ dug: number }>> {
  const started = Date.now();
  const { bot } = ctx;
  const names = Object.keys(bot.registry.blocksByName).filter((name) => TREE.test(name));
  const { feet, dig } = ground(ctx, names);
  const no = (error: string) =>
    fail("TARGET_UNREACHABLE", error, Date.now() - started, true, { workComplete: false });
  let dug = 0;
  let missed = 0;
  for (let steps = 0; steps < MAX_STEPS; steps += 1) {
    if (ctx.signal?.aborted)
      return fail("CANCELLED", "Climbing down cancelled", Date.now() - started, false, {
        workComplete: false,
      });
    if (!isUpATree(ctx)) return ok({ dug }, Date.now() - started);
    const here = feet();
    const step = nextStep(ctx, here, names);
    if (!step) return no("no way down out of the tree without a fall that hurts");
    const straightDown = step.to.x === here.x && step.to.z === here.z;
    if (straightDown) await toMiddle(ctx, here);
    // One at a time: a dig of several ends at the first that is part of a tree.
    for (const cell of step.dig) {
      const opened = await dig([cell]);
      if (!opened.success) return opened;
    }
    dug += step.dig.length;
    if (!straightDown) await stepToStandingCell(bot, step.to, ctx.signal, { maxDrop: SAFE_FALL });
    const there = () => {
      const now = feet();
      return (
        bot.entity.onGround && now.x === step.to.x && now.z === step.to.z && now.y <= step.to.y
      );
    };
    for (let tick = 0; tick < 30 && !there(); tick += 1) await bot.waitForTicks(1);
    if (!there() && (missed += 1) > MAX_MISSED) return no("the way down was not taken");
  }
  return no(`still up the tree after ${MAX_STEPS} steps`);
}
