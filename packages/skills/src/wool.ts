import { fail, ok, type ActionResult } from "@civ/shared";
import { hasNameTag, huntAnimal, isHuntable } from "./combat.js";
import type { SkillContext } from "./context.js";
import { collectItem } from "./gather.js";
import { countItem } from "./inventory-service.js";

const SHEEP_REACH = 32;
const MAX_SHEEP = 6;
/** The entity data index of a sheep's wool byte, after the baby flag: colour in the low four bits, then shorn. */
const WOOL_METADATA_INDEX = 17;
const COLOURS =
  "white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black".split(
    " ",
  );

/** The wool this animal would drop. The server leaves out what is usual: white and not shorn. */
function woolOf(ctx: SkillContext, entityId: number): string | undefined {
  const metadata = (ctx.bot.entities[entityId] as { metadata?: unknown[] } | undefined)?.metadata;
  const byte = Number(metadata?.[WOOL_METADATA_INDEX] ?? 0);
  return byte & 16 ? undefined : `${COLOURS[byte & 15]}_wool`;
}

/** Hunt sheep of one colour nearby until this much of their wool is held. */
export async function gatherWool(
  ctx: SkillContext,
  wool: string,
  amount: number,
): Promise<ActionResult<{ item: string; count: number }>> {
  const started = Date.now();
  const spent = () => Date.now() - started;
  const tried = new Set<number>();
  while (countItem(ctx, wool) < amount && tried.size < MAX_SHEEP) {
    if (ctx.signal?.aborted) return fail("CANCELLED", "Looking for wool cancelled", spent(), false);
    const sheep = ctx.body
      .nearbyEntities(SHEEP_REACH)
      .filter(
        (entity) =>
          entity.name.toLowerCase() === "sheep" &&
          !tried.has(entity.id) &&
          isHuntable(ctx, entity.id) &&
          woolOf(ctx, entity.id) === wool,
      )
      .sort((a, b) => a.distance - b.distance)[0];
    if (!sheep) break;
    tried.add(sheep.id);
    const hunted = await huntAnimal(ctx, sheep.id);
    if (ctx.signal?.aborted) return fail("CANCELLED", "Looking for wool cancelled", spent(), false);
    if (hunted.success) await collectItem(ctx, undefined, 10);
  }
  const held = countItem(ctx, wool);
  if (held >= amount) return ok({ item: wool, count: held }, spent());
  if (ctx.signal?.aborted) return fail("CANCELLED", "Looking for wool cancelled", spent(), false);
  const named = ctx.body
    .nearbyEntities(SHEEP_REACH)
    .some((entity) => entity.name.toLowerCase() === "sheep" && hasNameTag(ctx, entity.id));
  const spared = named ? "; those with a name tag are never killed" : "";
  return fail(
    "ITEM_NOT_FOUND",
    `${amount} ${wool} needed and ${held} held; no more sheep with ${wool} within reach${spared}`,
    spent(),
    true,
    { item: wool },
  );
}
