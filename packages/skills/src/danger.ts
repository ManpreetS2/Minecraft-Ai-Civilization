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

function dangerAt(ctx: SkillContext): string | undefined {
  const here = ctx.bot.entity?.position;
  if (!here) return undefined;
  const name = (dy: number) =>
    ctx.bot.blockAt(new Vec3Class(Math.floor(here.x), Math.floor(here.y) + dy, Math.floor(here.z)))
      ?.name;
  for (const block of [name(0), name(-1)]) {
    const kind = classifyHazardName(block);
    if (kind && kind !== "water") return `standing in or on ${block}`;
  }
  const short = (ctx.bot.oxygenLevel ?? 20) <= OXYGEN_LEAVE_WATER_AT;
  const head = name(1);
  if (short && (classifyHazardName(head) === "water" || UNDERWATER_PLANTS.has(head ?? ""))) {
    return "under water and short of air";
  }
  return undefined;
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
