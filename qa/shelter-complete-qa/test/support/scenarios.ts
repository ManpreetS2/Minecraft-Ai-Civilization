import { clearPad, coal, makeCitizen, makeWorld, runUntil, isComplete, trees, type Citizen, type Ore, type TickTrace } from "./rig.js";

export type Scenario = { c: Citizen; world: ReturnType<typeof makeWorld>["world"]; trace: TickTrace[]; complete: boolean };

/** Empty inventory, observable trees, optional observable coal ore. Runs the real pipeline until shelterComplete or the tick cap. */
export async function runEmptyStart(opts: { ores?: Ore[]; nTrees?: number; maxTicks?: number } = {}): Promise<Scenario> {
  const { world } = makeWorld();
  const c = makeCitizen({ world, trees: trees(opts.nTrees ?? 16), ores: opts.ores ?? [], inventory: [] });
  clearPad(world.blocks);
  for (const ore of opts.ores ?? []) world.blocks.set(`${ore.x},${ore.y},${ore.z}`, ore.block);
  if (c.fx.totalItems() !== 0) throw new Error("rig: start inventory must be empty");
  const trace = await runUntil(c, () => isComplete(c), opts.maxTicks ?? 260);
  return { c, world, trace, complete: isComplete(c) };
}
export { coal };
