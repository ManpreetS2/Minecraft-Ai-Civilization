import { blockMatchesPlan, concreteBlock, expandBlueprint, getBlueprint, listBlueprints, resolveMaterials, worldPosition, type ExpandedBlueprint, type StructureFeature } from "@civ/minecraft-knowledge";

export type Vec = { x: number; y: number; z: number };
export type ValidateFn = (expanded: ExpandedBlueprint, origin: Vec, getBlock: (pos: Vec) => string | undefined) => { ok: boolean; failures: string[]; placed: number; missing: number; wrong: number };

/** Candidate (this overlay) and baseline (QA_BASE_WT, d9acdf5) validators, loaded from their own source trees. */
export async function loadValidators(): Promise<{ cand: ValidateFn; base: ValidateFn }> {
  const cand = (await import("@civ/minecraft-knowledge")).validateExpandedStructure as unknown as ValidateFn;
  const baseWt = process.env.QA_BASE_WT;
  if (!baseWt) throw new Error("QA_BASE_WT (baseline d9acdf5 worktree) is required");
  const base = (await import(/* @vite-ignore */ `${baseWt}/packages/minecraft-knowledge/src/structures.ts`)).validateExpandedStructure as ValidateFn;
  return { cand, base };
}

export const ORIGIN: Vec = { x: 10, y: 64, z: 10 };
const key = (p: Vec) => `${p.x},${p.y},${p.z}`;

/** Build a perfect, fully placed world for the expansion (foundation = solid stone as already-solid ground). */
export function perfectWorld(expanded: ExpandedBlueprint, origin: Vec = ORIGIN): Map<string, string> {
  const w = new Map<string, string>();
  for (const b of expanded.blocks) {
    const p = worldPosition(origin, b.dx, b.dy, b.dz, expanded.blueprint.footprint, expanded.facing);
    w.set(key(p), b.skipIfSolid ? "stone" : b.role === "bed" ? "red_bed" : concreteBlock(b, expanded.materials));
  }
  return w;
}

export function cellOf(expanded: ExpandedBlueprint, b: ExpandedBlueprint["blocks"][number], origin: Vec = ORIGIN): Vec {
  return worldPosition(origin, b.dx, b.dy, b.dz, expanded.blueprint.footprint, expanded.facing);
}

export function run(fn: ValidateFn, expanded: ExpandedBlueprint, world: Map<string, string>, origin: Vec = ORIGIN) {
  return fn(expanded, origin, (p) => world.get(key(p)));
}
export { key };

export type Case = { id: string; set: string; extras: StructureFeature[]; expanded: ExpandedBlueprint };
/** Realistic extras only: the runtime default (chest+lighting, +crafting_table for houses) and each optional feature ALONE (no cell collisions). */
export function expansions(): Case[] {
  const out: Case[] = [];
  const push = (id: string, extras: StructureFeature[], bp: NonNullable<ReturnType<typeof getBlueprint>>) =>
    out.push({ id, set: extras.join("+") || "(none)", extras, expanded: expandBlueprint(bp, resolveMaterials(bp, {}), "south", extras) });
  for (const bp of listBlueprints()) {
    if (!bp.implemented) continue;
    if (bp.structureType === "FARM" || bp.structureType === "ROAD_SEGMENT") continue;
    const def: StructureFeature[] = bp.structureType === "SMALL_HOUSE" ? ["chest", "lighting", "crafting_table"] : ["chest", "lighting"];
    const defOk = def.filter((f) => bp.optionalFeatures.includes(f) || bp.requiredFeatures.includes(f));
    push(bp.id, defOk, bp);
    for (const f of bp.optionalFeatures) if (!(defOk.length === 1 && defOk[0] === f)) push(bp.id, [f as StructureFeature], bp);
  }
  return out;
}
export { getBlueprint, blockMatchesPlan };
