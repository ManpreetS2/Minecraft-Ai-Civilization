/** A hole in the ground, closed overhead: what keeps a citizen without a house alive through a night. */
import {
  closedIn,
  inOpenHole,
  isVerifiedStanding,
  stepToStandingCell,
} from "@civ/minecraft-adapter";
import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { COVERS, ground } from "./dig-stairs.js";
import { goToCell, placeAgainst } from "./world.js";

const SIDES = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;
/** Three make a body's height and its lid. The rest is for a side that is open: a slope, or a cave beside it. */
const MAX_DIGS = 6;
const PICKUP_MS = 2_000;
/** Nearer to the middle than this, the body fits through the hole it digs. */
const OFF_MIDDLE = 0.15;

const GROUND_NEAR = 5;

/** The step onto a cell ends short of its middle and slides on. This waits that out and does the rest at a sneak. */
export async function toMiddle({ bot, signal }: SkillContext, cell: Vec3): Promise<void> {
  const off = () => {
    const { x, z } = bot.entity.position;
    return Math.max(Math.abs(x - cell.x - 0.5), Math.abs(z - cell.z - 0.5));
  };
  const sliding = () => Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) > 0.01;
  for (let tries = 0; tries < 4; tries += 1) {
    for (let tick = 0; tick < 10 && sliding(); tick += 1) await bot.waitForTicks(1);
    if (signal?.aborted || off() <= OFF_MIDDLE) return;
    const eyes = bot.entity.position.y + 1;
    await bot.lookAt(new Vec3Class(cell.x + 0.5, eyes, cell.z + 0.5), true);
    try {
      bot.setControlState("sneak", true);
      bot.setControlState("forward", true);
      for (let tick = 0; tick < 10 && off() > OFF_MIDDLE; tick += 1) await bot.waitForTicks(1);
    } finally {
      bot.setControlState("forward", false);
      bot.setControlState("sneak", false);
    }
  }
}

/** Off somebody's floor, or its own wall, to the nearest ground that can be dug. Stays when there is none. */
async function toDiggableGround(ctx: SkillContext): Promise<void> {
  const { solid, feet, refusal } = ground(ctx);
  const diggable = ({ x, y, z }: Vec3) =>
    [1, 2, 3].every((down) => !refusal({ x, y: y - down, z })) && solid(x, y - 4, z);
  const here = feet();
  if (inOpenHole(ctx.bot) || diggable(here)) return;
  const spots: Vec3[] = [];
  for (let dx = -GROUND_NEAR; dx <= GROUND_NEAR; dx += 1)
    for (let dz = -GROUND_NEAR; dz <= GROUND_NEAR; dz += 1)
      for (let dy = -2; dy <= 1; dy += 1) {
        const cell = { x: here.x + dx, y: here.y + dy, z: here.z + dz };
        if (isVerifiedStanding(ctx.bot, cell) && diggable(cell)) spots.push(cell);
      }
  const away = (c: Vec3) => Math.hypot(c.x - here.x, c.y - here.y, c.z - here.z);
  spots.sort((a, b) => away(a) - away(b));
  for (const spot of spots.slice(0, 3)) {
    if (ctx.signal?.aborted) return;
    await goToCell(ctx, spot);
    if (diggable(feet())) return;
  }
}

export async function takeCover(
  ctx: SkillContext,
): Promise<ActionResult<{ closedIn: true; position: Vec3; cover?: string }>> {
  const started = Date.now();
  const { bot } = ctx;
  const { at, solid, feet, refusal, dig } = ground(ctx);
  const spent = () => Date.now() - started;
  const no = (error: string) =>
    fail("TARGET_UNREACHABLE", `No cover here: ${error}`, spent(), true, { workComplete: false });
  const cancelled = () =>
    fail("CANCELLED", "Stopped before the cover was closed", spent(), false, {
      workComplete: false,
    });
  const lid = () => {
    const held = bot.inventory.items();
    return COVERS.map((name) => held.find((item) => item.name === name)).find(Boolean);
  };

  if (closedIn(bot)) return ok({ closedIn: true, position: feet() }, spent());
  await toDiggableGround(ctx);
  if (ctx.signal?.aborted) return cancelled();
  // Off the edge of its cell the body would stay up on the block beside it.
  await stepToStandingCell(bot, feet(), ctx.signal, { maxDrop: 1 });
  await toMiddle(ctx, feet());

  for (let digs = 0; ; digs += 1) {
    if (ctx.signal?.aborted) return cancelled();
    const here = feet();
    const walled = [0, 1].every((up) =>
      SIDES.every(([x, z]) => solid(here.x + x, here.y + up, here.z + z)),
    );
    const over = { x: here.x, y: here.y + 2, z: here.z };
    if (walled && solid(over.x, over.y, over.z)) break;
    const support = SIDES.map(([x, z]) => at(over.x + x, over.y, over.z + z)).find(
      (block) => block && solid(block.position.x, block.position.y, block.position.z),
    );
    if (walled && support) {
      // What was just dug is picked up a moment later.
      for (const until = Date.now() + PICKUP_MS; !lid() && Date.now() < until;) {
        if (ctx.signal?.aborted) return cancelled();
        await bot.waitForTicks(2);
      }
      const cover = lid();
      if (!cover) return no("nothing is held to close it with (earth or stone)");
      if (ctx.authorizePlacement && !ctx.authorizePlacement(over))
        return no("a block may not be placed over it");
      try {
        await bot.equip(cover, "hand");
        const dest = new Vec3Class(over.x, over.y, over.z);
        await placeAgainst(ctx, support, dest, cover.name, dest.minus(support.position));
      } catch (error) {
        return no(error instanceof Error ? error.message : String(error));
      }
      if (!solid(over.x, over.y, over.z)) return no(`the ${cover.name} did not stay over it`);
      return ok({ closedIn: true, position: feet(), cover: cover.name }, spent());
    }
    if (digs >= MAX_DIGS) return no(`it is still open after ${digs} blocks down`);
    const below = { x: here.x, y: here.y - 1, z: here.z };
    const why = refusal(below);
    if (why) return no(why);
    if (!solid(below.x, below.y - 1, below.z)) return no("a hole is below");
    const dug = await dig([below]);
    if (!dug.success) return dug;
    const landed = () => bot.entity.onGround && feet().y <= below.y;
    // A hit pushes the body to the edge, where it hangs over the hole: it walks to the middle and falls in.
    for (let tick = 0; tick < 30 && !landed(); tick += 1) {
      if (tick >= 6 && bot.entity.onGround) {
        const eyes = bot.entity.position.y + 1;
        await bot.lookAt(new Vec3Class(below.x + 0.5, eyes, below.z + 0.5), true);
        bot.setControlState("forward", true);
      }
      await bot.waitForTicks(1);
      bot.setControlState("forward", false);
    }
    if (!landed()) return no("the body did not go down");
  }
  return ok({ closedIn: true, position: feet() }, spent());
}
