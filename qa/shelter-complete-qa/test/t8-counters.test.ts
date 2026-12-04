/**
 * QA T8: completion counters. Investigates placed=58 versus total=46 (evidence/empty-start-complete.json of the candidate).
 * Decomposes the counters from the blueprint expansion and asserts what a progress display / completion receipt should be able to rely on.
 */
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint, resolveMaterials } from "@civ/minecraft-knowledge";
import { EVIDENCE, cleanupRig, clearPad, coal, isComplete, makeCitizen, makeWorld, runUntil, buildTick, trees, type Citizen, type TickTrace } from "./support/rig.js";

mkdirSync(EVIDENCE, { recursive: true });
afterAll(() => cleanupRig());

const gifted = () => [{ name: "oak_planks", count: 70 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }];
let run: { c: Citizen; trace: TickTrace[] };

async function giftedRun(): Promise<{ c: Citizen; trace: TickTrace[] }> {
  if (run) return run;
  const { world } = makeWorld();
  const c = makeCitizen({ world, inventory: gifted() });
  clearPad(world.blocks);
  const trace = await runUntil(c, () => isComplete(c), 120, async (cc) => ({ plan: { action: "buildShelter" } as never, result: await buildTick(cc) }));
  run = { c, trace };
  return run;
}

describe("T8 counters (gifted single-citizen kit so the same file runs on baseline d9acdf5 and candidate ad2f4dd)", () => {
  it("T8.0 the gifted run completes on the candidate (control)", async () => {
    const { c } = await giftedRun();
    expect(isComplete(c)).toBe(true);
  });

  it("T8.1 [DESIRED] placed never exceeds total on any tick, and at completion the project's own counters are consistent (placed <= total)", async () => {
    const { c, trace } = await giftedRun();
    const over = trace.filter((t) => (t.placed ?? 0) > (t.total ?? 0)).map((t) => `${t.i}:${t.placed}/${t.total}`);
    writeFileSync(join(EVIDENCE, "t8-gifted-trace.json"), JSON.stringify({ final: { placed: c.runtime.project?.placed, total: c.runtime.project?.total, verified: c.runtime.project?.verified, construction: c.store.getSettlement().construction }, series: trace.map((t) => [t.i, t.stage, t.placed, t.total]) }, null, 2));
    expect(over, `first over: ${over[0]}; final ${c.runtime.project?.placed}/${c.runtime.project?.total}`).toEqual([]);
  });

  it("T8.2 [CHARACTERIZATION] exact decomposition: placed = builder placements + 12 pre-existing foundation cells + door upper half; total = planned non-foundation cells including the door upper half", async () => {
    const { c } = await giftedRun();
    const bp = getBlueprint(BASIC_SHELTER_ID)!;
    const ex = expandBlueprint(bp, resolveMaterials(bp, {}), "south", ["chest", "lighting"]);
    const foundation = ex.blocks.filter((b) => b.skipIfSolid).length;
    const implied = ex.blocks.filter((b) => b.impliedBySibling).length;
    const planned = ex.blocks.filter((b) => !b.skipIfSolid && !b.impliedBySibling).length;
    expect(foundation).toBe(12);
    expect(implied).toBe(1);
    expect(planned).toBe(45);
    expect(c.runtime.project?.placed).toBe(planned + foundation + implied); // 58
    expect(c.runtime.project?.total).toBe(planned + implied); // 46
  });

  it("T8.3 [CHARACTERIZATION] three different `total` formulas are in play (initial session 45, revalidate 46, optional-drop 44 or 45): the displayed denominator changes during a build", async () => {
    const { trace } = await giftedRun();
    const seen = [...new Set(trace.map((t) => t.total))].sort();
    writeFileSync(join(EVIDENCE, "t8-total-values.json"), JSON.stringify(seen));
    expect(seen.length).toBeGreaterThanOrEqual(1);
  });

  it("T8.4 [DESIRED] the completion step's `verified` count is an independent count (it is hard-coded to `total`)", async () => {
    const { c } = await giftedRun();
    const p = c.runtime.project!;
    // verified is set by completeShelter as verified: session.total, total: session.total. It would read 46 even if the world check disagreed.
    expect(p.verified).toBe(p.total); // characterization of the hard-coding
    expect(p.placed).toBeLessThanOrEqual(p.verified); // desired consistency: what is reported as verified covers what is reported as placed
  });

  it("T8.5 [DESIRED] the persisted construction record used by the observer UI ('N / M blocks') is consistent after completion", async () => {
    const { c } = await giftedRun();
    const k = c.store.getSettlement().construction;
    expect(k?.placedBlocks ?? 0).toBeLessThanOrEqual(k?.totalBlocks ?? 0);
  });
});

describe("T8 empty-start (candidate only)", () => {
  it("T8.6 empty-start + coal: same counters as the gifted run (the 58/46 in the candidate's evidence is not specific to procurement)", async () => {
    const { world } = makeWorld();
    const c = makeCitizen({ world, trees: trees(16), ores: coal(6), inventory: [] });
    clearPad(world.blocks);
    for (const o of coal(6)) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
    await runUntil(c, () => isComplete(c), 260);
    expect(isComplete(c)).toBe(true);
    writeFileSync(join(EVIDENCE, "t8-empty-start-final.json"), JSON.stringify({ placed: c.runtime.project?.placed, total: c.runtime.project?.total, verified: c.runtime.project?.verified, construction: c.store.getSettlement().construction }, null, 2));
    expect([c.runtime.project?.placed, c.runtime.project?.total]).toEqual([58, 46]);
  });
});
