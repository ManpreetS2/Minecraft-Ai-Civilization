import { fail, ok, type ActionResult, type Vec3 } from "@civ/shared";
import { navigationBackend } from "@civ/minecraft-adapter";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import type { SkillContext } from "./context.js";
import { findBlock } from "./observe.js";
import { countItem } from "./inventory-service.js";
import { lookAtPosition } from "./look.js";
import { WindowOpenError, WindowSession } from "./window-session.js";

const FURNACES = ["furnace", "smoker", "blast_furnace"];
const FUELS = [
  "lava_bucket",
  "coal_block",
  "blaze_rod",
  "coal",
  "charcoal",
  "dried_kelp_block",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "stick",
];

/** Vanilla smelts completed by one unit of fuel. Game table, not a copied routine. */
export function smeltsPerFuelUnit(name: string): number {
  if (name === "lava_bucket") return 100;
  if (name === "coal_block") return 80;
  if (name === "dried_kelp_block") return 20;
  if (name === "blaze_rod") return 12;
  if (name === "coal" || name === "charcoal") return 8;
  if (name === "stick") return 0.5;
  if (
    name.endsWith("_log") ||
    name.endsWith("_wood") ||
    name.endsWith("_stem") ||
    name.endsWith("_hyphae") ||
    name.endsWith("_planks")
  ) {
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
  /** Above 0 while it burns from fuel that was put in earlier. */
  fuel?: number | null;
  close: () => void;
};

/** How long a stopped citizen waits for the furnace to open again to take its items back. */
const RECOVER_WAIT_MS = 2_000;

/** Longest time between the messages for two slots of one furnace. */
const SLOT_GAP_MS = 500;

class NotOursError extends Error {
  constructor(furnace: string) {
    super(`The ${furnace} no longer holds exactly what was put in; taking nothing`);
  }
}

export function preferredFuel(ctx: SkillContext): string | undefined {
  return FUELS.find((name) => countItem(ctx, name) > 0);
}

function itemType(ctx: SkillContext, name: string): number | undefined {
  return (
    ctx.bot.registry.itemsByName[name]?.id ??
    ctx.bot.inventory.items().find((item) => item.name === name)?.type
  );
}

export async function smeltItem(
  ctx: SkillContext,
  input: string,
  output: string,
  count = 1,
  preferred?: Vec3,
  /** How long to wait for the batch. A furnace takes 10 s per item. */
  waitMs = Math.min(count * 11_000, 90_000),
): Promise<ActionResult<{ input: string; output: string; produced: number; workstation: string }>> {
  const started = Date.now();
  const knowledge = minecraftKnowledge();
  const inName = knowledge.normalizeItemName(input) || input;
  const outName = knowledge.normalizeItemName(output) || output;
  if (countItem(ctx, inName) < count) {
    return fail("MISSING_INGREDIENT", `Need ${count} ${inName}`, Date.now() - started, true, {
      item: inName,
    });
  }
  const fuel = preferredFuel(ctx);
  if (!fuel) {
    return fail(
      "MISSING_FUEL",
      "No coal/charcoal/planks/sticks for smelting",
      Date.now() - started,
      true,
    );
  }
  const found = preferred
    ? { success: true as const, data: { name: "furnace", position: preferred } }
    : await findBlock(ctx, FURNACES, 24);
  if (!found.success) {
    return fail(
      "WORKSTATION_UNAVAILABLE",
      "No furnace/smoker reachable",
      Date.now() - started,
      true,
    );
  }
  const move = await navigationBackend().navigateToInteractWithBlock(ctx.bot, found.data.position, {
    timeoutMs: ctx.timeoutMs ?? 12_000,
    signal: ctx.signal,
  });
  if (!move.success) return move;
  const block = ctx.bot.blockAt(
    new Vec3Class(
      Math.floor(found.data.position.x),
      Math.floor(found.data.position.y),
      Math.floor(found.data.position.z),
    ),
  );
  if (!block || !FURNACES.includes(block.name)) {
    return fail(
      "WORKSTATION_UNAVAILABLE",
      `Expected furnace, found ${block?.name ?? "none"}`,
      Date.now() - started,
      true,
    );
  }
  await lookAtPosition(ctx, found.data.position);
  const before = countItem(ctx, outName);
  const inType = itemType(ctx, inName);
  const fuelType = itemType(ctx, fuel);
  if (inType === undefined || fuelType === undefined) {
    return fail("UNKNOWN_ITEM", "Missing item ids for smelt", Date.now() - started, true);
  }
  let session: WindowSession<FurnaceWindow> | undefined;
  let furnace: FurnaceWindow | undefined;
  const open = async (stopped = false) => {
    session = await WindowSession.open(
      // Our items are worth one quick look into the furnace, even when stopped.
      stopped ? { ...ctx, signal: undefined } : ctx,
      block.name,
      () => ctx.bot.openFurnace(block) as unknown as Promise<FurnaceWindow>,
      stopped ? RECOVER_WAIT_MS : undefined,
    );
    furnace = session.window;
    return furnace;
  };
  /** The server can close the window while the food cooks: open it again, or our items stay inside. */
  const reopen = async (stopped = false) => {
    await session?.finish();
    // It may be far away now.
    if (session?.died) throw session.lost(block.name);
    await open(stopped);
  };
  let ownFuel = false;
  let fuelUnits = 0;
  let alreadyLit = false;
  let loaded = false;
  const inputBefore = countItem(ctx, inName);
  const fuelBefore = countItem(ctx, fuel);
  /** What the server confirmed is ours in the furnace: the input, cooked or not, and the fuel. */
  let put: { input: number; fuel: number } | undefined;
  /**
   * Others can use the furnace too, above all while it is closed. It is ours only as long as it holds
   * exactly what was put in, some of it cooked, and no more fuel than that.
   */
  const holdsOurs = (own: { input: number; fuel: number }) => {
    // The output first: something can finish cooking between two reads.
    const [cooked, raw, burning] = [
      furnace!.outputItem(),
      furnace!.inputItem(),
      furnace!.fuelItem(),
    ];
    return (
      (!raw || raw.name === inName) &&
      (!cooked || cooked.name === outName) &&
      (raw?.count ?? 0) + (cooked?.count ?? 0) === own.input &&
      (!ownFuel || !burning || (burning.name === fuel && burning.count <= own.fuel))
    );
  };
  const checkOurs = async () => {
    if (!furnace) return;
    // Never confirmed: what the citizen no longer holds is what went in.
    put ??= {
      input: inputBefore - countItem(ctx, inName),
      fuel: ownFuel ? fuelBefore - countItem(ctx, fuel) : 0,
    };
    // The server tells of the used ore and of what came out of it in two messages.
    const limit = Date.now() + SLOT_GAP_MS;
    while (!holdsOurs(put)) {
      if (Date.now() >= limit) throw new NotOursError(block.name);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  // Take back only what this citizen put in (and what was cooked from it).
  const recover = async () => {
    if (!furnace || !loaded) return;
    if (session?.closedByServer) await reopen(ctx.signal?.aborted);
    await checkOurs();
    // Input first, so nothing more can cook into the output after it has been emptied.
    if (furnace.inputItem() && furnace.takeInput) await furnace.takeInput();
    if (furnace.outputItem()) await furnace.takeOutput();
    if (ownFuel && furnace.fuelItem() && furnace.takeFuel) await furnace.takeFuel();
  };
  try {
    furnace = await open();
    if (furnace.inputItem() || furnace.outputItem()) {
      await session?.finish();
      return fail(
        "WORKSTATION_UNAVAILABLE",
        "The furnace holds someone's items; leaving them alone",
        Date.now() - started,
        true,
      );
    }
    loaded = true;
    await furnace.putInput(inType, null, count);
    if (!furnace.fuelItem()) {
      fuelUnits = Math.min(countItem(ctx, fuel), fuelUnitsNeeded(fuel, count));
      ownFuel = true;
      alreadyLit = Boolean(furnace.fuel);
      await furnace.putFuel(fuelType, null, fuelUnits);
    }
    if (await session?.confirm()) {
      const cooked = furnace.outputItem()?.count ?? 0;
      const input = cooked + (furnace.inputItem()?.count ?? 0);
      // Someone else can have filled the empty furnace at the same moment: only what was put in is ours.
      put = {
        input: Math.min(input, count),
        fuel: furnace.fuelItem()?.count ?? 0,
      };
      const fuelToo = ownFuel ? ` and ${fuel}` : "";
      // Lit since: one unit of ours is burning. More than the rest of ours: theirs is among it, so leave it.
      const burning = !alreadyLit && furnace.fuel ? 1 : 0;
      if (input > 0 && put.fuel > fuelUnits - burning) ownFuel = false;
      if (input === 0) throw new Error(`The ${block.name} did not take the ${inName}`);
      if (input > count) {
        // Not to be told apart any more: nothing is taken back.
        loaded = false;
        throw new Error(
          `Someone else filled the ${block.name} at the same moment; the ${inName}${fuelToo} put in are still inside, mixed with theirs`,
        );
      }
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !ctx.signal?.aborted) {
      if (session?.closedByServer) await reopen();
      await checkOurs();
      const out = furnace.outputItem();
      if (out && out.count >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const produced = furnace.outputItem()?.count ?? 0;
    await recover();
    await session?.finish();
    if (ctx.signal?.aborted) {
      return fail("CANCELLED", "Cooking cancelled", Date.now() - started, false);
    }
    if (produced < count) {
      return fail(
        "SMELT_FAILED",
        `Only ${produced} of ${count} ${outName} cooked in time`,
        Date.now() - started,
        true,
        { produced },
      );
    }
  } catch (error) {
    let left = "";
    try {
      await recover();
    } catch (reason) {
      left =
        reason instanceof NotOursError
          ? error instanceof NotOursError
            ? ""
            : `. ${reason.message}`
          : `; the ${inName} and fuel may still be in the ${block.name}`;
    }
    try {
      await session?.finish();
    } catch {
      // ignore
    }
    if (error instanceof WindowOpenError && error.cancelled)
      return fail("CANCELLED", error.message + left, Date.now() - started, false);
    return fail(
      "SMELT_FAILED",
      (error instanceof Error ? error.message : String(error)) + left,
      Date.now() - started,
      true,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const gained = countItem(ctx, outName) - before;
  if (gained < 1) {
    return fail(
      "VERIFY_FAILED",
      `Smelt finished but ${outName} inventory did not increase`,
      Date.now() - started,
      true,
    );
  }
  return ok(
    { input: inName, output: outName, produced: gained, workstation: block.name },
    Date.now() - started,
  );
}
