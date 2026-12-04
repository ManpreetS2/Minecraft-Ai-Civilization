/**
 * QA T1/T2/T6: empty-start completion with coal (lighting present) and without coal (lighting explicitly omitted),
 * independently audited in the WORLD, plus resource-accounting conservation.
 */
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE, auditShelter, cleanupRig, coalDug, logsDug, woodValueOfInventory, woodValueOfPlacements } from "./support/rig.js";
import { coal, runEmptyStart, type Scenario } from "./support/scenarios.js";

const out = EVIDENCE;
mkdirSync(out, { recursive: true });
afterAll(() => cleanupRig());

let withCoal: Scenario;
let noCoal: Scenario;

describe("T1 empty inventory + trees + coal ore", () => {
  it("T1.1 reaches project COMPLETED / shelterComplete through the real pipeline, from an empty inventory", async () => {
    withCoal = await runEmptyStart({ ores: coal(6) });
    const { c, trace, complete } = withCoal;
    writeFileSync(join(out, "t1-with-coal-trace.json"), JSON.stringify({ ticks: trace.length, tail: trace.slice(-12), project: { status: c.runtime.project?.status, stage: c.runtime.project?.stage, placed: c.runtime.project?.placed, total: c.runtime.project?.total, extras: c.runtime.project?.session?.extras, site: c.runtime.project?.site } }, null, 2));
    expect(complete, `trace tail ${JSON.stringify(trace.slice(-5))}`).toBe(true);
    expect(c.store.getSettlement().shelterComplete).toBe(true);
  });

  it("T1.2 the WORLD really contains the shelter (own audit: walls, floor, roof, 2-high door, headroom) and no gifted items were used", () => {
    const { c } = withCoal;
    const site = c.runtime.project!.site!;
    const audit = auditShelter(c, site, c.runtime.project!.session!.extras ?? []);
    writeFileSync(join(out, "t1-with-coal-audit.json"), JSON.stringify(audit, null, 2));
    expect(audit.wallMissing).toEqual([]);
    expect(audit.floorMissing).toEqual([]);
    expect(audit.roofMissing).toEqual([]);
    expect(audit.doorOk, `door ${audit.doorLower}/${audit.doorUpper}`).toBe(true);
    expect(audit.headroomOk).toBe(true);
    expect(logsDug(c)).toBeGreaterThan(0);
    expect(c.fx.stats.craftCalls.length).toBeGreaterThan(0);
  });

  it("T1.3 lighting really was made from mined coal (coal dug, torch crafted, a torch stands inside the shelter) and the chest exists", () => {
    const { c } = withCoal;
    const site = c.runtime.project!.site!;
    const audit = auditShelter(c, site, ["chest", "lighting"]);
    expect(coalDug(c)).toBeGreaterThanOrEqual(1);
    expect(c.fx.stats.craftCalls.some((x) => x.result === "torch")).toBe(true);
    expect(audit.torchesInShelter.length).toBe(1);
    expect(audit.chestsInShelter.length).toBe(1);
    expect(c.runtime.project!.session!.extras).toEqual(expect.arrayContaining(["chest", "lighting"]));
  });

  it("T1.4 [T6 accounting] no fabricated or duplicated material: used wood value <= 4 x logs dug; coal used <= coal dug; exactly one door item", () => {
    const { c } = withCoal;
    const budget = 4 * logsDug(c);
    const used = woodValueOfInventory(c) + woodValueOfPlacements(c);
    writeFileSync(join(out, "t1-with-coal-ledger.json"), JSON.stringify({ logsDug: logsDug(c), budget, used, slack: budget - used, coalDug: coalDug(c), inventory: Object.fromEntries(c.fx.bot.inventory.items().map((i) => [i.name, i.count])), placedHistogram: c.fx.stats.placed.reduce<Record<string, number>>((h, p) => ((h[p.name] = (h[p.name] ?? 0) + 1), h), {}) }, null, 2));
    expect(used).toBeLessThanOrEqual(budget + 1e-9);
    // every dropped log was not lost silently beyond what is lying on the ground: slack must be explainable (ground drops, not minted items)
    expect(budget - used).toBeGreaterThanOrEqual(0);
    const hist = c.fx.stats.placed.reduce<Record<string, number>>((h, p) => ((h[p.name] = (h[p.name] ?? 0) + 1), h), {});
    const doorCells = Object.entries(hist).filter(([k]) => k.endsWith("_door")).reduce((s, [, v]) => s + v, 0);
    expect(doorCells).toBe(2); // one item, lower+upper cells
    expect(hist.torch ?? 0).toBe(1);
    expect(hist.chest ?? 0).toBe(1);
    // no placement of any block the blueprint does not ask for (planks/door/chest/torch/crafting_table for crafting only)
    const allowed = new Set(["oak_planks", "oak_door", "chest", "torch", "crafting_table", "spruce_planks", "birch_planks"]);
    expect(Object.keys(hist).filter((k) => !allowed.has(k))).toEqual([]);
  });
});

describe("T2 no coal ore: lighting explicitly omitted, still honest COMPLETE", () => {
  it("T2.1 reaches COMPLETE and says lighting was omitted (extras no longer list it)", async () => {
    noCoal = await runEmptyStart({ ores: [] });
    const { c, trace, complete } = noCoal;
    writeFileSync(join(out, "t2-no-coal-trace.json"), JSON.stringify({ ticks: trace.length, tail: trace.slice(-8), extras: c.runtime.project?.session?.extras, placed: c.runtime.project?.placed, total: c.runtime.project?.total }, null, 2));
    expect(complete, `trace tail ${JSON.stringify(trace.slice(-5))}`).toBe(true);
    expect(c.runtime.project!.session!.extras ?? []).not.toContain("lighting");
  });

  it("T2.2 world audit: shelter whole, door whole, NO torch anywhere, no coal/torch/charcoal fabricated in inventory", () => {
    const { c } = noCoal;
    const audit = auditShelter(c, c.runtime.project!.site!, c.runtime.project!.session!.extras ?? []);
    expect(audit.wallMissing.concat(audit.floorMissing, audit.roofMissing)).toEqual([]);
    expect(audit.doorOk).toBe(true);
    expect(audit.torchesInShelter).toEqual([]);
    expect(c.fx.count("torch") + c.fx.count("coal") + c.fx.count("charcoal")).toBe(0);
    expect(coalDug(c)).toBe(0);
    expect(c.fx.stats.craftCalls.some((x) => x.result === "torch")).toBe(false);
    expect(c.fx.stats.placed.some((p) => p.name === "torch")).toBe(false);
  });

  it("T2.3 [T6] wood ledger conserved without coal as well", () => {
    const { c } = noCoal;
    const used = woodValueOfInventory(c) + woodValueOfPlacements(c);
    expect(used).toBeLessThanOrEqual(4 * logsDug(c) + 1e-9);
  });
});
