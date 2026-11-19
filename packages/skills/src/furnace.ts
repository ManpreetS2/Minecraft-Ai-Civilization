import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { navigationBackend } from "@civ/minecraft-adapter";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { findBlock } from "./observe.js";
import { countItem } from "./inventory-service.js";
import { lookAtPosition } from "./look.js";
import { cancelledResult, openWindowBounded, waitForSignal, WindowOpenError } from "./window-open.js";

const FURNACES = ["furnace", "smoker", "blast_furnace"];
/** Fuels preferredFuel / smeltItem accept. Kept in sync with planner cook eligibility. */
export const SMELT_FUEL_ITEMS = [
  "lava_bucket",
  "coal_block",
  "blaze_rod",
  "coal",
  "charcoal",
  "dried_kelp_block",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "bamboo_planks",
  "stick",
] as const;

const FUELS: readonly string[] = SMELT_FUEL_ITEMS;

export function isSmeltFuelItem(name: string): boolean {
  return (FUELS as readonly string[]).includes(name);
}

/** Vanilla smelts completed by one unit of fuel. Game table, not a copied routine. */
export function smeltsPerFuelUnit(name: string): number {
  if (name === "lava_bucket") return 100;
  if (name === "coal_block") return 80;
  if (name === "dried_kelp_block") return 20;
  if (name === "blaze_rod") return 12;
  if (name === "coal" || name === "charcoal") return 8;
  if (name === "stick") return 0.5;
  if (name.endsWith("_log") || name.endsWith("_wood") || name.endsWith("_stem") || name.endsWith("_hyphae") || name.endsWith("_planks")) {
    return 1.5;
  }
  return 0;
}

export function fuelUnitsNeeded(fuelName: string, smeltCount: number): number {
  const per = smeltsPerFuelUnit(fuelName);
  if (per <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.ceil(smeltCount / per));
}

type FurnaceWindow = {
  fuelItem: () => { name: string; count: number; type: number } | null;
  inputItem: () => { name: string; count: number; type: number } | null;
  outputItem: () => { name: string; count: number; type: number } | null;
  putInput: (type: number, metadata: number | null, count: number) => Promise<unknown>;
  putFuel: (type: number, metadata: number | null, count: number) => Promise<unknown>;
  takeOutput: () => Promise<unknown>;
  takeInput?: () => Promise<unknown>;
  takeFuel?: () => Promise<unknown>;
  close: () => void;
};

export function preferredFuel(ctx: SkillContext): string | undefined {
  return FUELS.find((name) => countItem(ctx, name) > 0);
}

function itemType(ctx: SkillContext, name: string): number | undefined {
  return ctx.bot.registry.itemsByName[name]?.id ?? ctx.bot.inventory.items().find((item) => item.name === name)?.type;
}

async function recoverFurnaceContents(furnace: FurnaceWindow): Promise<void> {
  try {
    if (furnace.inputItem() && furnace.takeInput) await furnace.takeInput();
  } catch {
    // Best-effort recovery; cancellation must still close the window.
  }
  try {
    if (furnace.fuelItem() && furnace.takeFuel) await furnace.takeFuel();
  } catch {
    // Best-effort recovery.
  }
}

function actionStillCurrent(ctx: SkillContext): boolean {
  return !ctx.signal?.aborted && ctx.isActionCurrent?.() !== false;
}

export async function smeltItem(
  ctx: SkillContext,
  input: string,
  output: string,
  count = 1,
  preferred?: Vec3,
): Promise<ActionResult<{ input: string; output: string; produced: number; workstation: string; position: Vec3 }>> {
  const started = Date.now();
  if (!actionStillCurrent(ctx)) {
    return cancelledResult(started, "smelting cancelled; action is no longer current");
  }
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    return fail("INVALID_ARGUMENT", "smelt count must be a bounded positive integer (1-64)", Date.now() - started, false);
  }
  const knowledge = minecraftKnowledge();
  const inName = knowledge.normalizeItemName(input) || input;
  const outName = knowledge.normalizeItemName(output) || output;
  if (typeof inName !== "string" || typeof outName !== "string") {
    return fail("INVALID_ARGUMENT", "smelt item names must be strings", Date.now() - started, false);
  }
  if (countItem(ctx, inName) < count) {
    return fail("MISSING_INGREDIENT", `Need ${count} ${inName}`, Date.now() - started, true, { item: inName });
  }
  const fuel = preferredFuel(ctx);
  if (!fuel) {
    return fail("MISSING_FUEL", "No coal/charcoal/planks/sticks for smelting", Date.now() - started, true);
  }
  const found = preferred
    ? { success: true as const, data: { name: "furnace", position: preferred } }
    : await findBlock(ctx, FURNACES, 24);
  if (!found.success) {
    return fail("WORKSTATION_UNAVAILABLE", "No furnace/smoker reachable", Date.now() - started, true);
  }
  const workstationPosition = {
    x: Math.floor(found.data.position.x),
    y: Math.floor(found.data.position.y),
    z: Math.floor(found.data.position.z),
  };
  const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, found.data.position, {
    timeoutMs: ctx.timeoutMs ?? 12_000,
    signal: ctx.signal,
  });
  if (!move.success) return move;
  if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled");
  const block = ctx.bot.blockAt(
    new Vec3Class(workstationPosition.x, workstationPosition.y, workstationPosition.z),
  );
  if (!block || !FURNACES.includes(block.name)) {
    return fail("WORKSTATION_UNAVAILABLE", `Expected furnace, found ${block?.name ?? "none"}`, Date.now() - started, true);
  }
  await lookAtPosition(ctx, found.data.position);
  const before = countItem(ctx, outName);
  const inType = itemType(ctx, inName);
  const fuelType = itemType(ctx, fuel);
  if (inType === undefined || fuelType === undefined) {
    return fail("UNKNOWN_ITEM", "Missing item ids for smelt", Date.now() - started, true);
  }
  let furnace: FurnaceWindow | undefined;
  try {
    if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled before the furnace opened");
    furnace = await openWindowBounded(
      ctx,
      () => Promise.resolve(ctx.bot.openFurnace(block) as unknown as FurnaceWindow),
      started,
    );
    if (!actionStillCurrent(ctx)) {
      await recoverFurnaceContents(furnace);
      furnace.close();
      return cancelledResult(started, "smelting cancelled before loading the furnace");
    }
    await furnace.putInput(inType, null, count);
    if (!furnace.fuelItem()) {
      if (!actionStillCurrent(ctx)) {
        await recoverFurnaceContents(furnace);
        furnace.close();
        return cancelledResult(started, "smelting cancelled before adding fuel");
      }
      const units = Math.min(countItem(ctx, fuel), fuelUnitsNeeded(fuel, count));
      await furnace.putFuel(fuelType, null, units);
    }
    const deadline = Date.now() + Math.min(ctx.timeoutMs ?? 30_000, 25_000);
    while (Date.now() < deadline) {
      if (!actionStillCurrent(ctx)) {
        await recoverFurnaceContents(furnace);
        furnace.close();
        return cancelledResult(started, "smelting cancelled while waiting for output");
      }
      const out = furnace.outputItem();
      if (out && out.count >= 1) break;
      await waitForSignal(ctx.signal, 400);
    }
    if (!actionStillCurrent(ctx)) {
      await recoverFurnaceContents(furnace);
      furnace.close();
      return cancelledResult(started, "smelting cancelled before taking output");
    }
    const produced = furnace.outputItem();
    if (!produced || produced.count < 1) {
      await recoverFurnaceContents(furnace);
      furnace.close();
      return fail("SMELT_FAILED", `${inName} did not produce ${outName} in time`, Date.now() - started, true);
    }
    await furnace.takeOutput();
    // The ingot is already in the inventory. Do not start another furnace click after cancellation:
    // the packet guard would refuse it and the catch below would hide a smelt that actually finished.
    if (!actionStillCurrent(ctx)) {
      await recoverFurnaceContents(furnace);
      furnace.close();
      const taken = countItem(ctx, outName) - before;
      if (taken >= 1) {
        return ok(
          { input: inName, output: outName, produced: taken, workstation: block.name, position: workstationPosition },
          Date.now() - started,
        );
      }
      return cancelledResult(started, "smelting cancelled after the output was taken");
    }
    if (furnace.inputItem() && furnace.takeInput) await furnace.takeInput();
    if (!actionStillCurrent(ctx)) {
      await recoverFurnaceContents(furnace);
      furnace.close();
      const taken = countItem(ctx, outName) - before;
      if (taken >= 1) {
        return ok(
          { input: inName, output: outName, produced: taken, workstation: block.name, position: workstationPosition },
          Date.now() - started,
        );
      }
      return cancelledResult(started, "smelting cancelled before recovering fuel");
    }
    if (furnace.fuelItem() && furnace.takeFuel) await furnace.takeFuel();
    furnace.close();
  } catch (error) {
    try {
      if (furnace) await recoverFurnaceContents(furnace);
      furnace?.close();
    } catch {
      // ignore
    }
    const taken = countItem(ctx, outName) - before;
    if (taken >= 1) {
      return ok(
        { input: inName, output: outName, produced: taken, workstation: block.name, position: workstationPosition },
        Date.now() - started,
      );
    }
    if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled");
    if (error instanceof WindowOpenError) {
      return fail(error.code, error.message, Date.now() - started, error.code === "TIMEOUT");
    }
    return fail("SMELT_FAILED", error instanceof Error ? error.message : String(error), Date.now() - started, true);
  }
  if (!actionStillCurrent(ctx)) {
    const taken = countItem(ctx, outName) - before;
    if (taken >= 1) {
      return ok(
        { input: inName, output: outName, produced: taken, workstation: block.name, position: workstationPosition },
        Date.now() - started,
      );
    }
    return cancelledResult(started, "smelting cancelled");
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const gained = countItem(ctx, outName) - before;
  if (gained < 1) {
    return fail("VERIFY_FAILED", `Smelt finished but ${outName} inventory did not increase`, Date.now() - started, true);
  }
  return ok(
    { input: inName, output: outName, produced: gained, workstation: block.name, position: workstationPosition },
    Date.now() - started,
  );
}
