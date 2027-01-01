/**
 * Verified collect/mine skill. Physical gather: mineflayer-tool equipForBlock,
 * SAFE approach, dig, pickup, inventory/world verification. Claims and
 * blacklists stay in this wrapper.
 */
import { fail, ok, type ActionResult, type ErrorCode, type Vec3 } from "@civ/shared";
import {
  equipToolForBlock,
  leavesUnder,
  navigationBackend,
  overheadInReach,
  pickBestResourceTarget,
  SAFE_FALL_MAX_DROP,
  shouldBlacklistTarget,
  type BrokenBy,
} from "@civ/minecraft-adapter";
import { minecraftKnowledge, refuseAccidentalPropertyBreak } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { findBlockCandidates } from "./observe.js";
import { collectItem, leaveLiquid, leaveWaterIfLowOxygen } from "./gather.js";
import { inventorySpace, canFitDrop } from "./inventory.js";
import { expectedDropItems } from "./drop-mapping.js";
import { digUnlessAborted, goneNote } from "./dig-abort.js";
import { lookAtPosition } from "./look.js";
import { groundUnderLog, walkableGround } from "./ledge.js";
import { equipForBlock } from "./tools.js";

/**
 * Logs each body skipped because they stand behind a drop (#115). This is not a timed blacklist:
 * every gather checks the route again, so they return once the citizen can walk to them.
 */
const behindDrop = new WeakMap<object, Map<string, number>>();
/** The route search does not model jumps, so a held log still gets an occasional real attempt. */
const HELD_RETRY_MS = 10 * 60_000;

/** One log after another out of reach once took a citizen four and a half minutes. */
const FRUITLESS_MS = 60_000;

export async function collectResource(
  ctx: SkillContext,
  names: string[],
  amount = 1,
  maxDistance = 48,
  prefer?: Vec3,
  opts: {
    dropWaitMs?: number;
    /** Pass over a block this citizen may not take and try the next, instead of ending there. Never takes it. */
    passOverUnauthorized?: boolean;
  } = {},
): Promise<ActionResult<{ name: string; collected: number; position: Vec3 }>> {
  const started = Date.now();
  const knowledge = minecraftKnowledge();
  const before = countMatching(ctx, names);
  let lastPos: Vec3 | undefined;
  let lastName = names[0] ?? "block";
  let mined = 0;
  /** Of the blocks that went, those that went by this citizen's own dig, and how the last other one went. */
  let brokenBy: BrokenBy | undefined;
  let ownDigs = 0;
  let searchedSince = started;
  let passedOver = 0;
  const skipped = new Set<string>();
  // One route search per standing cell, made only when a walk to low wood fails.
  let route: { from: string; reaches: (log: Vec3) => boolean } | undefined;
  const walkableFromHere = () => {
    const from = JSON.stringify(ctx.bot.entity?.position.floored?.() ?? ctx.bot.entity?.position);
    if (route?.from !== from) route = { from, reaches: walkableGround(ctx) };
    return route.reaches;
  };
  const heldBack = behindDrop.get(ctx.body) ?? new Map<string, number>();
  behindDrop.set(ctx.body, heldBack);
  const stillBehindDrop = (position: Vec3): boolean => {
    const id = `${position.x},${position.y},${position.z}`;
    const since = heldBack.get(id);
    if (since === undefined) return false;
    if (Date.now() - since < HELD_RETRY_MS && !walkableFromHere()(position)) {
      // Keep reporting the ledge: "no block found" would send the caller off wandering.
      lastApproachFailure ??= {
        code: "HAZARD_BLOCKED",
        error: "The wood stands below a drop with no safe way down",
      };
      return true;
    }
    heldBack.delete(id);
    return false;
  };
  let lastApproachFailure: { code: ErrorCode; error: string } | undefined;

  while (countMatching(ctx, names) - before < amount) {
    if (ctx.signal?.aborted) {
      return fail(
        "INTERRUPTED",
        "collectResource interrupted for this citizen",
        Date.now() - started,
        true,
        {
          collected: countMatching(ctx, names) - before,
          inventoryPreserved: true,
          workComplete: false,
        },
      );
    }
    if (!canFitDrop(ctx, names) && inventorySpace(ctx) <= 0) {
      return fail(
        "INVENTORY_FULL",
        "Inventory is full; store items before mining more",
        Date.now() - started,
        true,
      );
    }
    const countAtIterationStart = countMatching(ctx, names);
    const candidates = [
      ...(prefer ? [{ name: names[0] ?? "block", position: prefer }] : []),
      // Held logs are filtered out below, so ask for that many more.
      ...findBlockCandidates(
        ctx,
        names,
        maxDistance,
        Math.min(200, 20 + heldBack.size + passedOver),
      ),
    ].filter(
      (candidate) =>
        !skipped.has(`${candidate.position.x},${candidate.position.y},${candidate.position.z}`) &&
        !stillBehindDrop(candidate.position),
    );
    if (candidates.length === 0) break;
    const best = pickBestResourceTarget(ctx.bot, candidates, {
      blacklisted: (pos) => ctx.body.unreachable.has(pos),
      hazardsNear: (pos) =>
        ctx.body
          .nearbyEntities(8)
          .filter((e) => e.hostile && Math.hypot(e.position.x - pos.x, e.position.z - pos.z) < 6)
          .length,
    });
    if (!best || best.score < -100) {
      return fail(
        "TARGET_UNREACHABLE",
        `No reachable ${names.join("/")} target`,
        Date.now() - started,
        true,
      );
    }
    if (ctx.authorizeGatherBlock && !ctx.authorizeGatherBlock(best.position)) {
      if (opts.passOverUnauthorized && !ctx.signal?.aborted) {
        skipped.add(`${best.position.x},${best.position.y},${best.position.z}`);
        passedOver += 1;
        continue;
      }
      return fail(
        "ACCESS_DENIED",
        "Gathering target is not authorized",
        Date.now() - started,
        false,
      );
    }
    const key = `${best.position.x},${best.position.y},${best.position.z}`;
    const block = ctx.bot.blockAt(
      new Vec3Class(
        Math.floor(best.position.x),
        Math.floor(best.position.y),
        Math.floor(best.position.z),
      ),
    );
    if (!block || !names.includes(block.name)) {
      skipped.add(key);
      ctx.body.unreachable.mark(best.position, 8_000);
      continue;
    }
    await lookAtPosition(ctx, best.position);
    const pluginEquip = await equipToolForBlock(ctx.bot, block);
    if (!pluginEquip.equipped && pluginEquip.error?.includes("NoItem")) {
      return fail(
        "MISSING_TOOL",
        `Need a suitable tool to harvest ${block.name}`,
        Date.now() - started,
        true,
        {
          item: block.name,
        },
      );
    }
    if (!pluginEquip.equipped) {
      const equipped = await equipForBlock(ctx, best.name);
      if (!equipped.success && equipped.code === "MISSING_TOOL") return equipped;
    }
    const held = ctx.bot.heldItem?.name;
    if (!knowledge.canHarvest(best.name, held)) {
      return fail(
        "MISSING_TOOL",
        `Need a suitable tool to harvest ${best.name}`,
        Date.now() - started,
        true,
        {
          item: best.name,
        },
      );
    }
    let gone = blockMissing(ctx, best.position, block.name);
    let by: BrokenBy | undefined = gone ? "unknown" : undefined;
    if (!gone) {
      const overhead = overheadInReach(ctx.bot, best.position);
      // Leaves would hold its drop up there.
      for (const cell of (overhead && leavesUnder(ctx.bot, best.position)) || []) {
        const leaf = ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
        if (!leaf?.name.endsWith("_leaves") || ctx.authorizeGatherBlock?.(cell) === false) break;
        const cleared = await digUnlessAborted(ctx, leaf).catch(() => undefined);
        if (!cleared || cleared === "aborted") break;
      }
      const approach = overhead
        ? ok(undefined, 0)
        : await navigationBackend().navigateToInteractWithBlock(ctx.bot, best.position, {
            timeoutMs: ctx.timeoutMs ?? 18_000,
            signal: ctx.signal,
          });
      const here = ctx.bot.entity?.position;
      const reach = here
        ? Math.hypot(best.position.x - here.x, best.position.y - here.y, best.position.z - here.z)
        : 99;
      // A VERIFY_FAILED approach ("eye-reach is not enough") means navigation gave up out of reach
      // (e.g. a log high on a tall trunk): skip it and try a lower or other log instead.
      // #115: a tree standing below a drop the citizen may not take is not worth digging from
      // above (the drop falls out of reach) or retrying log by log.
      const drop = approach.success ? 0 : ledgeDrop(ctx, best.position, block.name);
      const walkable =
        !approach.success &&
        drop > SAFE_FALL_MAX_DROP &&
        shouldBlacklistTarget(approach.code) &&
        walkableFromHere();
      const belowLedge = walkable !== false && !walkable(best.position);
      if (!approach.success && (reach > 4.5 || approach.code === "VERIFY_FAILED" || belowLedge)) {
        if (belowLedge) {
          skipped.add(key);
          heldBack.set(`${best.position.x},${best.position.y},${best.position.z}`, Date.now());
          for (const other of candidates) {
            const { x, z } = other.position;
            if (Math.hypot(x - best.position.x, z - best.position.z) > SAME_GROVE_RADIUS) continue;
            if (ledgeDrop(ctx, other.position, other.name) <= SAFE_FALL_MAX_DROP) continue;
            if (walkable && walkable(other.position)) continue;
            skipped.add(`${x},${other.position.y},${z}`);
            heldBack.set(`${x},${other.position.y},${z}`, Date.now());
          }
          lastApproachFailure = {
            code: approach.code,
            error: `${approach.error}; the wood stands ${drop} blocks below with no safe way down`,
          };
          continue;
        }
        if (shouldBlacklistTarget(approach.code)) {
          // Repeat failures on the same target keep it out for minutes, not one attempt's length.
          ctx.body.unreachable.markEscalating(best.position, 25_000);
        }
        skipped.add(key);
        lastApproachFailure = { code: approach.code, error: approach.error };
        if (Date.now() - searchedSince > FRUITLESS_MS) break;
        continue;
      }
      let current = ctx.bot.blockAt(
        new Vec3Class(
          Math.floor(best.position.x),
          Math.floor(best.position.y),
          Math.floor(best.position.z),
        ),
      );
      if (!current || current.name === "air") {
        gone = true;
        by = "unknown";
      } else {
        if (!names.includes(current.name)) {
          skipped.add(key);
          continue;
        }
        const protectedBlock = refuseAccidentalPropertyBreak(current.name);
        if (!protectedBlock.ok) {
          skipped.add(key);
          return fail(protectedBlock.code, protectedBlock.error, Date.now() - started, false);
        }
        // Same rule as mineBlock: never dig while feet or head are in liquid.
        if (await leaveLiquid(ctx, best.position)) {
          ctx.body.unreachable.mark(best.position, 20_000);
          return fail(
            "HAZARD_BLOCKED",
            "Standing in water after approach; refusing dig to avoid drowning",
            Date.now() - started,
            true,
            { collected: countMatching(ctx, names) - before, workComplete: false },
          );
        }
        await lookAtPosition(ctx, best.position);
        // Navigation/look yield to other clients. Never dig a newly substituted block.
        current = ctx.bot.blockAt(
          new Vec3Class(
            Math.floor(best.position.x),
            Math.floor(best.position.y),
            Math.floor(best.position.z),
          ),
        );
        if (!current || !names.includes(current.name)) {
          skipped.add(key);
          continue;
        }
        if (ctx.authorizeGatherBlock && !ctx.authorizeGatherBlock(best.position)) {
          return fail(
            "ACCESS_DENIED",
            "Gathering access changed before digging",
            Date.now() - started,
            false,
          );
        }
        if (ctx.signal?.aborted) {
          return fail(
            "INTERRUPTED",
            "collectResource interrupted before dig",
            Date.now() - started,
            true,
            {
              collected: countMatching(ctx, names) - before,
              inventoryPreserved: true,
              workComplete: false,
            },
          );
        }
        try {
          const dug = await digUnlessAborted(ctx, current);
          if (dug === "aborted") {
            return fail(
              "INTERRUPTED",
              "collectResource interrupted during dig",
              Date.now() - started,
              true,
              {
                collected: countMatching(ctx, names) - before,
                inventoryPreserved: true,
                workComplete: false,
              },
            );
          }
          if (dug !== "done") by = dug;
        } catch (error) {
          ctx.body.unreachable.mark(best.position, 20_000);
          skipped.add(key);
          return fail(
            "DIG_FAILED",
            error instanceof Error ? error.message : String(error),
            Date.now() - started,
            true,
          );
        }
        gone = blockMissing(ctx, best.position, current.name);
        if (!gone) {
          return fail(
            "VERIFY_FAILED",
            `Block ${current.name} still present after dig`,
            Date.now() - started,
            true,
          );
        }
      }
    }
    mined += 1;
    searchedSince = Date.now();
    if (by) brokenBy = by;
    else ownDigs += 1;
    lastPos = best.position;
    lastName = block.name;
    // Drops spawn a few ticks after the dig and can land below/away from the citizen (high trunk logs):
    // retry pickup within a bounded radius and time, then judge by the real inventory delta.
    const dropWaitMs = Math.max(0, opts.dropWaitMs ?? DROP_WAIT_MS);
    const deadline = Date.now() + dropWaitMs;
    // One walk can use up the time on a drop that hangs in the leaves: this one gets a second try.
    let triesLeft = dropWaitMs > 0 ? 2 : 1;
    do {
      triesLeft -= 1;
      await collectItem(ctx, undefined, DROP_PICKUP_RADIUS);
      if (countMatching(ctx, names) > countAtIterationStart) break;
      if (ctx.signal?.aborted || (Date.now() >= deadline && triesLeft <= 0)) break;
      await new Promise((resolve) => setTimeout(resolve, DROP_POLL_MS));
    } while (Date.now() < deadline || triesLeft > 0);
    await waitForInventoryGain(
      ctx,
      () => countMatching(ctx, names),
      countAtIterationStart,
      Math.max(0, deadline - Date.now()),
    );
    await leaveWaterIfLowOxygen(ctx);
    if (mined >= Math.max(1, amount)) break;
  }

  const gained = countMatching(ctx, names) - before;
  if (gained <= 0) {
    // Every candidate was skipped as unreachable: keep the truthful navigation failure.
    if (mined === 0 && lastApproachFailure) {
      return fail(lastApproachFailure.code, lastApproachFailure.error, Date.now() - started, true, {
        collected: 0,
        workComplete: false,
      });
    }
    const notOwn = ownDigs === 0 ? brokenBy : undefined;
    return fail(
      mined > 0 ? "ITEM_NOT_FOUND" : "BLOCK_NOT_FOUND",
      mined > 0
        ? notOwn
          ? `${goneNote(lastName, notOwn)}, and no drop was collected`
          : `Broke ${lastName} but did not collect a drop into inventory`
        : `Could not collect ${names.join("/")}`,
      Date.now() - started,
      true,
      {
        mined: ownDigs,
        collected: 0,
        workComplete: false,
        position: lastPos,
        ...(mined > 0 && lastPos ? { dropLeft: whereDropsLie(ctx, lastPos) } : {}),
        ...(notOwn ? { brokenBy: notOwn } : {}),
      },
    );
  }
  return ok(
    { name: lastName, collected: gained, position: lastPos ?? { x: 0, y: 0, z: 0 } },
    Date.now() - started,
  );
}

/** What became of a drop that was not picked up, as far as the body can see. */
export function whereDropsLie(ctx: SkillContext, from: Vec3): string {
  const here = ctx.bot.entity?.position;
  const drop = Object.values(ctx.bot.entities ?? {})
    .filter((entity) => entity.position && /^item$/i.test(entity.name ?? ""))
    .map(({ position }) => ({
      position,
      away: Math.hypot(position.x - from.x, position.y - from.y, position.z - from.z),
    }))
    .sort((a, b) => a.away - b.away)[0];
  if (!drop || !here || drop.away > 16) return "no drop is in sight";
  const { x, y, z } = drop.position;
  const cell = (dy: number) =>
    ctx.bot.blockAt(new Vec3Class(Math.floor(x), Math.floor(y + dy), Math.floor(z)))?.name ??
    "nothing known";
  const aside = Math.round(Math.hypot(x - here.x, z - here.z));
  const up = Math.round(y - here.y);
  const height = up === 0 ? "level with you" : `${Math.abs(up)} ${up > 0 ? "above" : "below"} you`;
  return `a drop lies ${aside} blocks away, ${height}, in ${cell(0.1)} on ${cell(-0.4)}`;
}

/** Trees this close to one below a ledge are behind the same drop. */
const SAME_GROVE_RADIUS = 8;

/** How far below the citizen's feet the ground under a log is; 0 for other blocks. */
function ledgeDrop(ctx: SkillContext, position: Vec3, name: string): number {
  const feet = ctx.bot.entity?.position.y;
  if (feet === undefined || !name.endsWith("_log")) return 0;
  const ground = groundUnderLog(ctx, position);
  return ground === undefined ? 0 : Math.floor(feet + 0.01) - ground;
}

function blockMissing(ctx: SkillContext, position: Vec3, expected: string): boolean {
  const after = ctx.bot.blockAt(
    new Vec3Class(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)),
  );
  return !after || after.name === "air" || after.name === "cave_air" || after.name !== expected;
}

/** A log from up the trunk falls, cannot be picked up for half a second, and has to be walked to. */
const DROP_WAIT_MS = 3_000;
const DROP_POLL_MS = 40;
const DROP_PICKUP_RADIUS = 8;

async function waitForInventoryGain(
  ctx: SkillContext,
  current: () => number,
  baseline: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (current() <= baseline) {
    if (ctx.signal?.aborted || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, DROP_POLL_MS));
  }
  return true;
}

function countMatching(ctx: SkillContext, names: string[]): number {
  const set = expectedDropItems(names);
  return ctx.bot.inventory
    .items()
    .filter((item) => set.has(item.name))
    .reduce((sum, item) => sum + item.count, 0);
}
