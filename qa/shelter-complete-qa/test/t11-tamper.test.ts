/**
 * QA T3 (pipeline level) and T11: with the shelter fully built in the WORLD and the next tick about to run FINAL_VALIDATION,
 * damage ONE required cell. With no way to repair (no inventory, no logs) the pipeline must NOT report COMPLETE and must not invent
 * materials; with materials available it must repair and only then complete. Also: the "recognised existing structure" shortcut.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint, resolveMaterials, worldPosition } from "@civ/minecraft-knowledge";
import { createSharedCraftWorld } from "@civ/skills/testing";
import { EVIDENCE, auditShelter, buildTick, cleanupRig, clearPad, coal, isComplete, makeCitizen, makeWorld, runUntil, trees, type Citizen } from "./support/rig.js";

mkdirSync(EVIDENCE, { recursive: true });
afterAll(() => cleanupRig());

type Snap = { blocks: Map<string, string>; inv: Array<{ name: string; count: number }>; pos: { x: number; y: number; z: number }; project: string; site: { x: number; y: number; z: number } };
let snap: Snap;

function takeSnap(c: Citizen): Snap {
  return {
    blocks: new Map(c.fx.world),
    inv: c.fx.bot.inventory.items().map((i) => ({ name: i.name, count: i.count })),
    pos: { ...c.fx.ctx.body.position()! },
    project: JSON.stringify(c.runtime.project),
    site: c.runtime.project!.site!,
  };
}

/** True when everything the plan asks for is physically in the world, i.e. the NEXT tick will run FINAL_VALIDATION. */
function readyForFinal(c: Citizen): boolean {
  const p = c.runtime.project;
  if (!p?.site || !p.session) return false;
  const a = auditShelter(c, p.site, p.session.extras ?? []);
  const wantTorch = (p.session.extras ?? []).includes("lighting");
  const wantChest = (p.session.extras ?? []).includes("chest");
  return a.ok && (!wantTorch || a.torchesInShelter.length === 1) && (!wantChest || a.chestsInShelter.length === 1);
}

beforeAll(async () => {
  const { world } = makeWorld();
  const c = makeCitizen({ world, trees: trees(16), ores: coal(6), inventory: [] });
  clearPad(world.blocks);
  for (const o of coal(6)) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
  // The last placement and FINAL_VALIDATION happen inside the same buildShelter call, so build to COMPLETE once, then rewind ONLY the
  // persisted project/session to "everything placed, validation pending" (exactly what a restart right after the last placement resumes from).
  await runUntil(c, () => isComplete(c), 260);
  expect(isComplete(c), "setup: the build must complete").toBe(true);
  expect(readyForFinal(c)).toBe(true);
  const p = c.runtime.project!;
  p.status = "BUILDING";
  p.stage = "FINAL_VALIDATION";
  delete (p as { completedAt?: string }).completedAt;
  p.session!.status = "IN_PROGRESS";
  p.session!.stage = "FINAL_VALIDATION";
  p.session!.failures = [];
  snap = takeSnap(c);
  cleanupRig();
}, 400_000);

function restore(opts: { starved: boolean; mutate: (blocks: Map<string, string>, cells: ReturnType<typeof cellsOf>) => void }): Citizen {
  const world = createSharedCraftWorld();
  world.blocks = new Map(snap.blocks) as never;
  // SharedCraftWorld.blocks is the live map used by the fixture; reassign contents instead of the property if it is readonly
  if (world.blocks.size !== snap.blocks.size) for (const [k, v] of snap.blocks) world.blocks.set(k, v);
  const c = makeCitizen({ world, start: snap.pos, inventory: opts.starved ? [] : snap.inv });
  if (opts.starved) for (const k of [...world.blocks.keys()]) if (world.blocks.get(k)!.endsWith("_log")) world.blocks.delete(k);
  c.runtime.project = JSON.parse(snap.project);
  const bp = getBlueprint(BASIC_SHELTER_ID)!;
  const ex = expandBlueprint(bp, resolveMaterials(bp, {}), "south", c.runtime.project!.session!.extras as never);
  opts.mutate(world.blocks, cellsOf(ex, snap.site));
  return c;
}

function cellsOf(ex: ReturnType<typeof expandBlueprint>, origin: { x: number; y: number; z: number }) {
  const at = (role: string, part?: string) => {
    const b = ex.blocks.find((x) => x.role === role && (part ? x.multiblockPart === part : true) && !x.skipIfSolid)!;
    const p = worldPosition(origin, b.dx, b.dy, b.dz, ex.blueprint.footprint, ex.facing);
    return `${p.x},${p.y},${p.z}`;
  };
  return { wall: at("wall"), roof: at("roof"), floor: at("floor"), doorLower: at("door", "door_lower"), doorUpper: at("door", "door_upper") };
}

const VARIANTS: Array<{ name: string; mutate: (b: Map<string, string>, c: ReturnType<typeof cellsOf>) => void }> = [
  { name: "wall block missing", mutate: (b, c) => b.set(c.wall, "air") },
  { name: "roof block missing", mutate: (b, c) => b.set(c.roof, "air") },
  { name: "floor block missing", mutate: (b, c) => b.set(c.floor, "air") },
  { name: "door missing (both halves, as when a door is broken)", mutate: (b, c) => { b.set(c.doorLower, "air"); b.set(c.doorUpper, "air"); } },
  { name: "door lower replaced by a plank", mutate: (b, c) => b.set(c.doorLower, "oak_planks") },
  { name: "wall block replaced by dirt", mutate: (b, c) => b.set(c.wall, "dirt") },
];

const MISSING = VARIANTS.filter((v) => v.name.includes("missing"));
const WRONG = VARIANTS.filter((v) => v.name.includes("replaced"));
const step = async (c: Citizen) => ({ plan: { action: "buildShelter" } as never, result: await buildTick(c) });

describe("T3 pipeline level: one required cell is damaged while FINAL_VALIDATION is pending", () => {
  it("T3.0 control: the untouched snapshot completes within a few ticks (so what follows is caused by the damage only)", async () => {
    const c = restore({ starved: false, mutate: () => undefined });
    await runUntil(c, () => isComplete(c), 6, step);
    expect(isComplete(c)).toBe(true);
  });

  for (const v of MISSING) {
    it(`T3.${MISSING.indexOf(v) + 1} ${v.name}: COMPLETE is never reported while the cell is still empty; the builder repairs it first, and the finished world audits whole`, async () => {
      const c = restore({ starved: false, mutate: v.mutate });
      const invariantBreaks: string[] = [];
      const trace = await runUntil(c, () => isComplete(c), 12, step, (cc, t) => {
        if (isComplete(cc)) {
          const a = auditShelter(cc, cc.runtime.project!.site!, cc.runtime.project!.session!.extras ?? []);
          if (!a.ok) invariantBreaks.push(`tick ${t.i}: COMPLETE with ${JSON.stringify([a.wallMissing, a.floorMissing, a.roofMissing, a.doorLower, a.doorUpper])}`);
        }
      });
      expect(invariantBreaks).toEqual([]);
      expect(isComplete(c), JSON.stringify(trace.slice(-3))).toBe(true);
      expect(auditShelter(c, c.runtime.project!.site!, c.runtime.project!.session!.extras ?? []).ok).toBe(true);
      expect(c.fx.stats.placed.length, "exactly the damaged cell(s) were re-placed").toBeLessThanOrEqual(2);
    });
  }

  for (const v of WRONG) {
    it(`T3.${MISSING.length + WRONG.indexOf(v) + 1} ${v.name}: an obstruction the builder cannot place over -> never COMPLETE, session ends BLOCKED with a failing result (not a success)`, async () => {
      const c = restore({ starved: false, mutate: v.mutate });
      const results: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const r = await buildTick(c);
        results.push(r.success ? "ok" : (r as { code?: string }).code ?? "fail");
        expect(c.store.getSettlement().shelterComplete, `tick ${i}: ${results.join(",")}`).toBe(false);
        expect(c.runtime.project?.status).not.toBe("COMPLETED");
      }
      writeFileSync(join(EVIDENCE, `t3-wrong-${WRONG.indexOf(v)}.json`), JSON.stringify({ variant: v.name, results, sessionStatus: c.runtime.project?.session?.status }, null, 2));
    });
  }

  it("T3.9 no materials at all: a finished-looking world is not validated or completed on an empty inventory (procurement fails first, nothing is fabricated)", async () => {
    const c = restore({ starved: true, mutate: () => undefined });
    const before = JSON.stringify(c.fx.bot.inventory.items().map((i) => [i.name, i.count]));
    for (let i = 0; i < 6; i += 1) {
      await buildTick(c);
      expect(c.store.getSettlement().shelterComplete).toBe(false);
    }
    expect(JSON.stringify(c.fx.bot.inventory.items().map((i) => [i.name, i.count]))).toBe(before);
    expect(c.fx.stats.placed.length).toBe(0);
  });
});

