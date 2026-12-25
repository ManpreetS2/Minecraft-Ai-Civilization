import { fail, type ActionResult, type Vec3 } from "@civ/shared";
import { moveTo, type SkillContext } from "@civ/skills";
import { Vec3 as Vec3Class } from "vec3";

/** Nearer than this, using the place walks there itself. */
const NEAR_BLOCKS = 48;
/** Walks of `timeoutMs` in one go: about 350 blocks of open ground. */
const WALKS = 4;
export const WALK_BACK_BLOCKS = 320;

export const blocksAway = (ctx: SkillContext, place: Vec3): number => {
  const here = ctx.body.position();
  return here ? Math.hypot(here.x - place.x, here.y - place.y, here.z - place.z) : Infinity;
};

/**
 * Walk back to something of the citizen's own that is too far off to be loaded, or to be reached in one walk. Undefined
 * once it is near enough to use; otherwise why it is not.
 */
export async function walkBackTo(
  ctx: SkillContext,
  place: Vec3,
  what: string,
): Promise<ActionResult | undefined> {
  const near = () =>
    blocksAway(ctx, place) <= NEAR_BLOCKS &&
    Boolean(ctx.bot.blockAt(new Vec3Class(place.x, place.y, place.z)));
  let spent = 0;
  for (let walk = 0; walk < WALKS; walk += 1) {
    if (near()) return undefined;
    const before = blocksAway(ctx, place);
    const walked = await moveTo(ctx, place, 8);
    spent += walked.durationMs;
    if (ctx.signal?.aborted)
      return fail("CANCELLED", `Walking back to my ${what} cancelled`, spent, false);
    if (near()) return undefined;
    if (before - blocksAway(ctx, place) < 4)
      return fail(
        walked.success ? "TARGET_UNREACHABLE" : walked.code,
        `Could not get back to my ${what}: ${walked.success ? "it cannot be seen from here" : walked.error}`,
        spent,
        true,
      );
  }
  return fail(
    "TIMEOUT",
    `Still walking back to my ${what}: ${Math.round(blocksAway(ctx, place))} blocks left`,
    spent,
    true,
  );
}
