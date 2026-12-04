/**
 * QA T3 / T4 / T10: the static COMPLETE validator, candidate (ad2f4dd) vs baseline (d9acdf5), on perfect worlds with ONE deliberate defect.
 * Required block missing / wrong must refuse COMPLETE; an optional block that is merely absent may pass; an optional block that is WRONG
 * should not pass; no other blueprint may be weakened for required blocks.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE } from "./support/rig.js";
import { cellOf, expansions, key, loadValidators, perfectWorld, run } from "./support/validators.js";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint, resolveMaterials } from "@civ/minecraft-knowledge";

mkdirSync(EVIDENCE, { recursive: true });

type Row = { blueprint: string; set: string; role: string; optional: boolean; defect: string; cand: { ok: boolean; failures: string[] }; base: { ok: boolean; failures: string[] } };
const rows: Row[] = [];

async function matrix(): Promise<Row[]> {
  if (rows.length) return rows;
  const { cand, base } = await loadValidators();
  for (const { id, set, expanded } of expansions()) {
    const perfect = perfectWorld(expanded);
    const c0 = run(cand, expanded, perfect);
    const b0 = run(base, expanded, perfect);
    rows.push({ blueprint: id, set, role: "(none)", optional: false, defect: "control: perfect world", cand: { ok: c0.ok, failures: c0.failures }, base: { ok: b0.ok, failures: b0.failures } });
    for (const b of expanded.blocks) {
      if (b.skipIfSolid) continue; // foundation: already-solid ground, not placed
      const cell = cellOf(expanded, b);
      for (const defect of ["absent", "wrong:dirt", "wrong:lava"] as const) {
        const w = new Map(perfect);
        if (defect === "absent") w.set(key(cell), "air");
        else w.set(key(cell), defect === "wrong:dirt" ? "dirt" : "lava");
        const c = run(cand, expanded, w);
        const bs = run(base, expanded, w);
        rows.push({ blueprint: id, set, role: b.role + (b.multiblockPart ? `:${b.multiblockPart}` : ""), optional: Boolean(b.optional), defect, cand: { ok: c.ok, failures: c.failures }, base: { ok: bs.ok, failures: bs.failures } });
      }
    }
  }
  writeFileSync(join(EVIDENCE, "t3-validator-matrix.json"), JSON.stringify(rows, null, 2));
  return rows;
}

describe("T3 required wall / roof / floor / door missing or wrong MUST refuse COMPLETE (basic_shelter_v1 and every implemented box blueprint)", () => {
  it("T3.0 controls: a perfect world validates on candidate and baseline for every blueprint (the matrix can fail only because of the injected defect)", async () => {
    const r = (await matrix()).filter((x) => x.defect === "control: perfect world");
    expect(r.length).toBeGreaterThanOrEqual(10);
    for (const x of r) { expect(x.cand.ok, `${x.blueprint} candidate`).toBe(true); expect(x.base.ok, `${x.blueprint} baseline`).toBe(true); }
  });

  it("T3.1 basic_shelter_v1: removing or corrupting ANY single required block (wall, floor, roof, door lower, door upper) is refused", async () => {
    const r = (await matrix()).filter((x) => x.blueprint === BASIC_SHELTER_ID && x.set === "chest+lighting" && !x.optional && x.defect !== "control: perfect world");
    const roles = new Set(r.map((x) => x.role));
    for (const need of ["wall", "floor", "roof", "door:door_lower", "door:door_upper"]) expect([...roles], `role ${need} present in matrix`).toContain(need);
    const accepted = r.filter((x) => x.cand.ok);
    expect(accepted.map((x) => `${x.role}/${x.defect}`)).toEqual([]);
    expect(r.length).toBeGreaterThanOrEqual(45 * 3 - 3);
  });

  it("T3.2 every implemented blueprint: every REQUIRED block defect refused on the candidate exactly as on the baseline (no weakening)", async () => {
    const r = (await matrix()).filter((x) => !x.optional && x.defect !== "control: perfect world");
    const weakened = r.filter((x) => x.cand.ok && !x.base.ok);
    expect(weakened.map((x) => `${x.blueprint}[${x.set}]/${x.role}/${x.defect}`)).toEqual([]);
    expect(r.filter((x) => x.cand.ok).map((x) => `${x.blueprint}[${x.set}]/${x.role}/${x.defect}`)).toEqual([]);
  });

  it("T3.3 the failure codes name the real cause (roof hole -> ROOF_INCOMPLETE, door hole -> ENTRANCE_BLOCKED, any -> STRUCTURE_INCOMPLETE)", async () => {
    const r = (await matrix()).filter((x) => x.blueprint === BASIC_SHELTER_ID && x.set === "chest+lighting" && x.defect === "absent");
    const roof = r.find((x) => x.role === "roof")!;
    const door = r.find((x) => x.role === "door:door_lower")!;
    expect(roof.cand.failures).toEqual(expect.arrayContaining(["ROOF_INCOMPLETE", "STRUCTURE_INCOMPLETE"]));
    expect(door.cand.failures).toEqual(expect.arrayContaining(["ENTRANCE_BLOCKED", "STRUCTURE_INCOMPLETE"]));
  });
});

describe("T4 optional block: deliberately WRONG versus merely ABSENT (basic_shelter_v1 with chest + lighting)", () => {
  it("T4.1 [intended] a merely ABSENT optional torch/chest no longer blocks COMPLETE on the candidate (and did on the baseline)", async () => {
    const r = (await matrix()).filter((x) => x.blueprint === BASIC_SHELTER_ID && x.set === "chest+lighting" && x.optional && x.defect === "absent");
    expect(r.map((x) => x.role).sort()).toEqual(["chest", "lighting"]);
    for (const x of r) { expect(x.cand.ok, `${x.role} candidate`).toBe(true); expect(x.base.ok, `${x.role} baseline`).toBe(false); }
  });

  it("T4.2 [DESIRED] a WRONG optional block (dirt where the torch/chest belongs, or lava) is NOT accepted as a complete shelter", async () => {
    const r = (await matrix()).filter((x) => x.blueprint === BASIC_SHELTER_ID && x.set === "chest+lighting" && x.optional && x.defect.startsWith("wrong"));
    expect(r.length).toBe(4);
    expect(r.filter((x) => x.cand.ok).map((x) => `${x.role}/${x.defect}`), "baseline refused all of these: " + JSON.stringify(r.map((x) => x.base.ok))).toEqual([]);
  });

  it("T4.3 [CHARACTERIZATION] baseline refused every wrong optional block; the candidate silently accepts them (placed counter does not even count them)", async () => {
    const r = (await matrix()).filter((x) => x.blueprint === BASIC_SHELTER_ID && x.set === "chest+lighting" && x.optional && x.defect.startsWith("wrong"));
    expect(r.every((x) => x.base.ok === false)).toBe(true);
  });
});

describe("T10 the optional-validation change must not weaken OTHER blueprints", () => {
  it("T10.1 per blueprint: list every OPTIONAL block whose defect (absent / wrong / hazard) the baseline refused and the candidate now accepts", async () => {
    const r = (await matrix()).filter((x) => x.optional && x.defect !== "control: perfect world");
    const weak = r.filter((x) => x.base.ok === false && x.cand.ok === true);
    const byBp: Record<string, string[]> = {};
    for (const x of weak) (byBp[`${x.blueprint}[${x.set}]`] ??= []).push(`${x.role}/${x.defect}`);
    writeFileSync(join(EVIDENCE, "t10-weakened-by-blueprint.json"), JSON.stringify(byBp, null, 2));
    // DESIRED: absent optional extras may pass, but wrong/hazard optional blocks must not.
    const wrongAccepted = weak.filter((x) => x.defect.startsWith("wrong"));
    expect(wrongAccepted.map((x) => `${x.blueprint}[${x.set}]/${x.role}/${x.defect}`)).toEqual([]);
  });

  it("T10.3 [CHARACTERIZATION] an optional extra of another blueprint that is merely ABSENT (bed, furnace, crafting table, chest, lighting) is now accepted where the baseline refused; counted per blueprint", async () => {
    const r = (await matrix()).filter((x) => x.optional && x.defect === "absent" && x.base.ok === false && x.cand.ok === true);
    const byBp: Record<string, number> = {};
    for (const x of r) byBp[x.blueprint] = (byBp[x.blueprint] ?? 0) + 1;
    writeFileSync(join(EVIDENCE, "t10-absent-weakened-count.json"), JSON.stringify(byBp, null, 2));
    expect(Object.keys(byBp).sort()).toEqual(["basic_shelter_v1", "small_house_v1", "small_warehouse_v1", "starter_house_v1", "storage_shed_v1", "workshop_cabin_v1"]);
  });

  it("T10.2 required-feature blueprints: a feature the blueprint REQUIRES (e.g. lighting/chest where required) is still enforced when absent", async () => {
    const wl = (await matrix()).filter((x) => !x.optional && (x.role === "lighting" || x.role === "chest") && x.defect === "absent");
    for (const x of wl) expect(x.cand.ok, `${x.blueprint}/${x.role}`).toBe(false);
  });
});

describe("T8 placed / total consistency at the validator level", () => {
  it("T8.1 [DESIRED] validateExpandedStructure's `placed` never exceeds the number of planned non-implied, non-skip blocks", async () => {
    const { cand } = await loadValidators();
    const bp = getBlueprint(BASIC_SHELTER_ID)!;
    const ex = expandBlueprint(bp, resolveMaterials(bp, {}), "south", ["chest", "lighting"]);
    const res = run(cand, ex, perfectWorld(ex));
    const planned = ex.blocks.filter((b) => !b.skipIfSolid && !b.impliedBySibling).length;
    writeFileSync(join(EVIDENCE, "t8-validator-counters.json"), JSON.stringify({ placedReported: res.placed, plannedExcludingSkipAndImplied: planned, blocks: ex.blocks.length }, null, 2));
    expect(res.placed).toBeLessThanOrEqual(planned);
  });
});
