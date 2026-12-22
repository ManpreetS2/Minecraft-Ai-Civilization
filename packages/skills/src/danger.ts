/**
 * A citizen standing in fire or lava, or short of air under water, gets out before it builds on.
 * It only moves to a cell the existing hazard checks verify; nothing here relaxes them.
 */
import {
  classifyHazardName,
  retreatCellIfVerified,
  retreatFromHazard,
} from "@civ/minecraft-adapter";
import { fail, type ActionResult } from "@civ/shared";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { OXYGEN_LEAVE_WATER_AT } from "./gather.js";

/** Water plants fill their cell with water. */
const UNDERWATER_PLANTS = new Set(["kelp", "kelp_plant", "seagrass", "tall_seagrass"]);

/** Half the width of a player: the body reaches this far either side of its position. */
const HALF_WIDTH = 0.3;

/** Judged over every block the body overlaps, not only the one under its centre. */
function dangerAt(ctx: SkillContext): string | undefined {
  const here = ctx.bot.entity?.position;
  if (!here) return undefined;
  const span = (at: number) => [
    ...new Set([Math.floor(at - HALF_WIDTH), Math.floor(at + HALF_WIDTH - 1e-6)]),
  ];
  const columns = span(here.x).flatMap((x) => span(here.z).map((z) => [x, z] as const));
  const y = Math.floor(here.y);
  const name = (x: number, z: number, dy: number) =>
    ctx.bot.blockAt(new Vec3Class(x, y + dy, z))?.name;
  const hot = (block: string | undefined) => {
    const kind = classifyHazardName(block);
    return Boolean(kind && kind !== "water");
  };
  // Under the centre, anything hot; under an edge, magma, which burns whatever stands on it.
  const below = name(Math.floor(here.x), Math.floor(here.z), -1);
  if (hot(below)) return `standing in or on ${below}`;
  for (const [x, z] of columns) {
    for (const block of [name(x, z, 0), name(x, z, 1)]) {
      if (hot(block)) return `standing in or on ${block}`;
    }
    if (name(x, z, -1) === "magma_block") return "standing in or on magma_block";
  }
  if ((ctx.bot.oxygenLevel ?? 20) > OXYGEN_LEAVE_WATER_AT) return undefined;
  const wet = columns.some(([x, z]) => {
    const head = name(x, z, 1);
    return classifyHazardName(head) === "water" || UNDERWATER_PLANTS.has(head ?? "");
  });
  return wet ? "under water and short of air" : undefined;
}

/** Undefined once it is safe to carry on; otherwise the reason the action must not run. */
export async function getClearOfDanger(ctx: SkillContext): Promise<ActionResult | undefined> {
  const danger = dangerAt(ctx);
  if (!danger) return undefined;
  const here = ctx.bot.entity!.position;
  for (const heading of [
    { dx: 1, dz: 0 },
    { dx: -1, dz: 0 },
    { dx: 0, dz: 1 },
    { dx: 0, dz: -1 },
  ]) {
    if (ctx.signal?.aborted) {
      return fail("CANCELLED", "Cancelled while getting clear of danger", 0, false);
    }
    if (!retreatCellIfVerified(ctx.bot, here, heading)) continue;
    await retreatFromHazard(ctx.bot, heading, ctx.signal);
    if (!dangerAt(ctx)) return undefined;
  }
  return fail("HAZARD_BLOCKED", `${danger}, with no safe step out`, 0, true);
}
