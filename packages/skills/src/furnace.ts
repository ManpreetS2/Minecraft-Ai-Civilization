import { fail, ok, runBoundedCleanup, type ActionResult, type Vec3 } from "@civ/shared";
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

const activeFurnaces = new Set<string>();
const CLEANUP_MS = 180; // Within the action boundary's default abort grace.

type Slot = { name: string; count: number; type: number };
type LoadedSlot = { type: number; name: string; count: number };

function isOwnRemainder(slot: Slot, loaded: LoadedSlot | undefined): boolean {
  // Minecraft may leave a bucket in the fuel slot after consuming lava.
  const matches = (slot.type === loaded?.type && slot.name === loaded?.name) ||
    (loaded?.name === "lava_bucket" && slot.name === "bucket");
  return loaded !== undefined && matches && Number.isSafeInteger(slot.count) && slot.count > 0 && slot.count <= loaded.count;
}

async function recoverSlots(
  furnace: FurnaceWindow,
  input: LoadedSlot | undefined,
  fuel: LoadedSlot | undefined,
  mayRecover: () => boolean,
  abortDeadline: () => number | undefined,
): Promise<string[]> {
  const failures: string[] = [];
  const deadline = Math.min(Date.now() + CLEANUP_MS, abortDeadline() ?? Infinity);
  const slots = [
    { name: "input", read: () => furnace.inputItem(), take: furnace.takeInput, loaded: input },
    { name: "fuel", read: () => furnace.fuelItem(), take: furnace.takeFuel, loaded: fuel },
  ];
  for (const { name, read, take, loaded } of slots) {
    const slot = read();
    if (!slot) continue;
    const remaining = deadline - Date.now();
    if (!take || !isOwnRemainder(slot, loaded) || !mayRecover() || remaining <= 0) {
      failures.push(`${name} was left in the furnace: ownership or cleanup permission could not be verified`);
      continue;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        runBoundedCleanup(() => take.call(furnace), { packets: ["window_click"], deadlineMs: remaining }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("cleanup deadline expired")), remaining);
        }),
      ]);
      if (read()) failures.push(`${name} was not cleared by recovery`);
    } catch (error) {
      failures.push(`${name} recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return failures;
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
  mayUse?: (position: Vec3) => boolean,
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
  if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled before approaching the furnace");
  const workstationPosition = {
    x: Math.floor(found.data.position.x),
    y: Math.floor(found.data.position.y),
    z: Math.floor(found.data.position.z),
  };
  if (mayUse && !mayUse(workstationPosition)) {
    return fail("ACCESS_DENIED", "Furnace is not authorized for this citizen", Date.now() - started, false);
  }
  const position = new Vec3Class(workstationPosition.x, workstationPosition.y, workstationPosition.z);
  const staleFurnace = (name: string) => fail(
    "WORKSTATION_UNAVAILABLE", `Expected furnace, found ${name}`, Date.now() - started, true,
    { staleFurnace: workstationPosition },
  );
  const observed = ctx.bot.blockAt(position);
  if (observed && !FURNACES.includes(observed.name)) return staleFurnace(observed.name);
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "") ?? "overworld";
  const key = JSON.stringify([dimension, position.x, position.y, position.z]);
  if (activeFurnaces.has(key)) return fail("CONTAINER_BUSY", "Another citizen is working at this furnace", Date.now() - started, true);
  activeFurnaces.add(key);

  let abortAt: number | undefined;
  const noteAbort = () => { abortAt = Date.now(); };
  ctx.signal?.addEventListener("abort", noteAbort, { once: true });
  let furnace: FurnaceWindow | undefined;
  let emptyWindow = false;
  let loadedInput: LoadedSlot | undefined;
  let loadedFuel: LoadedSlot | undefined;
  let produced = 0;
  let workstation = "furnace";
  let problem: { code: "CANCELLED" | "SMELT_FAILED" | "VERIFY_FAILED" | "TIMEOUT" | "ACCESS_DENIED"; message: string; retryable: boolean } | undefined;
  let cleanup: string[] = [];
  const cancel = () => ({ code: "CANCELLED" as const, message: "Smelting cancelled", retryable: false });
  try {
    const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, position, {
      timeoutMs: ctx.timeoutMs ?? 12_000,
      signal: ctx.signal,
    });
    if (!move.success) return move;
    if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled");
    const block = ctx.bot.blockAt(position);
    if (block && !FURNACES.includes(block.name)) return staleFurnace(block.name);
    if (!block) return fail("WORKSTATION_UNAVAILABLE", "Furnace could not be observed", Date.now() - started, true);
    workstation = block.name;
    await lookAtPosition(ctx, position);
    const inType = itemType(ctx, inName);
    const fuelType = itemType(ctx, fuel);
    if (inType === undefined || fuelType === undefined) {
      return fail("UNKNOWN_ITEM", "Missing item ids for smelt", Date.now() - started, true);
    }
    if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled before the furnace opened");
    if (mayUse && !mayUse(workstationPosition)) {
      return fail("ACCESS_DENIED", "Furnace authorization changed", Date.now() - started, false);
    }
    furnace = await openWindowBounded(
      ctx, () => Promise.resolve(ctx.bot.openFurnace(block) as unknown as FurnaceWindow), started,
    );
    if (!actionStillCurrent(ctx)) return cancelledResult(started, "smelting cancelled before loading the furnace");
    if (mayUse && !mayUse(workstationPosition)) {
      return fail("ACCESS_DENIED", "Furnace authorization changed", Date.now() - started, false);
    }
    if (furnace.inputItem() || furnace.fuelItem() || furnace.outputItem()) {
      return fail("CONTAINER_BUSY", "Furnace has pre-existing contents", Date.now() - started, true);
    }
    emptyWindow = true;

    await furnace.putInput(inType, null, count);
    loadedInput = { type: inType, name: inName, count };
    if (!actionStillCurrent(ctx)) {
      problem = cancel();
    } else if (mayUse && !mayUse(workstationPosition)) {
      problem = { code: "ACCESS_DENIED", message: "Furnace authorization changed after loading input", retryable: false };
    } else if (furnace.fuelItem()) {
      problem = { code: "VERIFY_FAILED", message: "Fuel appeared before this action could load it", retryable: false };
    } else {
      const units = Math.min(countItem(ctx, fuel), fuelUnitsNeeded(fuel, count));
      await furnace.putFuel(fuelType, null, units);
      loadedFuel = { type: fuelType, name: fuel, count: units };
      const deadline = Date.now() + Math.min(ctx.timeoutMs ?? 30_000, 25_000);
      while (Date.now() < deadline && actionStillCurrent(ctx) && !furnace.outputItem()) {
        await waitForSignal(ctx.signal, 400);
      }

      const output = furnace.outputItem();
      const input = furnace.inputItem();
      if (!actionStillCurrent(ctx)) {
        problem = cancel();
      } else if (!output) {
        problem = { code: "SMELT_FAILED", message: `${inName} did not produce ${outName} in time`, retryable: true };
      } else if (output.name !== outName || !Number.isSafeInteger(output.count) || output.count <= 0 ||
        (input != null && !isOwnRemainder(input, loadedInput)) || output.count + (input?.count ?? 0) > count ||
        (mayUse && !mayUse(workstationPosition))) {
        problem = { code: "VERIFY_FAILED", message: "Furnace output could not be attributed to this cook", retryable: false };
      } else {
        const before = countItem(ctx, outName);
        const expected = output.count;
        await furnace.takeOutput();
        produced = countItem(ctx, outName) - before;
        if (!actionStillCurrent(ctx)) {
          problem = cancel();
        } else if (produced !== expected) {
          problem = { code: "VERIFY_FAILED", message: "Furnace output transfer was not confirmed", retryable: false };
        }
      }
    }
  } catch (error) {
    if (!actionStillCurrent(ctx)) {
      problem = cancel();
    } else if (error instanceof WindowOpenError) {
      problem = { code: error.code, message: error.message, retryable: error.code === "TIMEOUT" };
    } else {
      problem = { code: "SMELT_FAILED", message: error instanceof Error ? error.message : String(error), retryable: false };
    }
  } finally {
    try {
      if (furnace && emptyWindow) {
        // A stale generation without an abort has no cleanup authority. An aborted action can
        // recover only within its original grace window and while it still holds the furnace.
        cleanup = await recoverSlots(furnace, loadedInput, loadedFuel,
          () => (mayUse?.(workstationPosition) ?? true) && (actionStillCurrent(ctx) || abortAt !== undefined),
          () => abortAt === undefined ? undefined : abortAt + CLEANUP_MS);
        if (furnace.outputItem()) cleanup.push("Uncollected output was left in the furnace");
      }
    } catch (error) {
      cleanup.push(`Could not verify furnace cleanup: ${String(error)}`);
    } finally {
      try { furnace?.close(); } catch (error) { cleanup.push(`Furnace window close failed: ${String(error)}`); }
      ctx.signal?.removeEventListener("abort", noteAbort);
      activeFurnaces.delete(key);
    }
  }
  if (!actionStillCurrent(ctx)) problem ??= cancel();
  if (problem || cleanup.length) {
    return fail(
      problem?.code ?? "VERIFY_FAILED",
      [problem?.message, ...cleanup].filter(Boolean).join("; "),
      Date.now() - started,
      !cleanup.length && (problem?.retryable ?? false),
      { produced, cleanupFailures: cleanup },
    );
  }
  return ok({ input: inName, output: outName, produced, workstation, position: workstationPosition }, Date.now() - started);
}
