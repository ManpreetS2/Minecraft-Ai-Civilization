/**
 * QA T7: two citizens, concurrent (Promise.all with a bot-dispatching navigation backend), competing for the same trees, coal and site.
 */
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cellClaimKey } from "../../../packages/agent-core/src/claims.js";
import { EVIDENCE, auditShelter, cleanupRig, clearPad, coal, coalDug, isComplete, logsDug, makeCitizen, makeWorld, tick, trees, useDispatchNav, woodValueOfInventory, woodValueOfPlacements, buildTick, type Citizen } from "./support/rig.js";

mkdirSync(EVIDENCE, { recursive: true });
afterAll(() => cleanupRig());

function allPlaced(cs: Citizen[]) {
  return cs.flatMap((c) => c.fx.stats.placed.map((p) => ({ by: c.id, ...p })));
}
function dupCells(cs: Citizen[]): string[] {
  const seen = new Map<string, string[]>();
  for (const p of allPlaced(cs)) {
    const k = `${p.position.x},${p.position.y},${p.position.z}`;
    seen.set(k, [...(seen.get(k) ?? []), `${p.by}:${p.name}`]);
  }
  return [...seen].filter(([, v]) => v.length > 1).map(([k, v]) => `${k} ${v.join("+")}`);
}

describe("T7 two citizens, ONE settlement project (shared runtime + store), truly concurrent, empty inventories", () => {
  it("T7.1 [DESIRED] exactly one shelter is built and verified; no cell is placed twice; no material is duplicated or fabricated across the two bodies", async () => {
    const { world } = makeWorld();
    const a = makeCitizen({ world, id: "citizen_atlas", name: "Atlas", start: { x: 0.5, y: 64, z: 0.5 }, trees: trees(16), ores: coal(6), inventory: [] });
    const b = makeCitizen({ world, id: "citizen_maya", name: "Maya", start: { x: 1.5, y: 64, z: 0.5 }, inventory: [], store: a.store, runtime: a.runtime, dbPath: a.dbPath });
    b.store.upsertCitizen({ id: "citizen_maya", name: "Maya", minecraftUsername: "Maya", createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
    clearPad(world.blocks);
    for (const o of coal(6)) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
    useDispatchNav([a, b]);
    expect(a.fx.totalItems() + b.fx.totalItems()).toBe(0);
    let ticks = 0;
    for (; ticks < 260; ticks += 1) {
      await Promise.all([tick(a, { nav: false }), tick(b, { nav: false })]);
      if (isComplete(a)) break;
    }
    const sess = a.runtime.project?.session;
    writeFileSync(join(EVIDENCE, "t7-shared-summary.json"), JSON.stringify({ ticks, complete: isComplete(a), sessionStatus: sess?.status, sessionStage: sess?.stage, sessionFailures: sess?.failures, project: { status: a.runtime.project?.status, site: a.runtime.project?.site, placed: a.runtime.project?.placed, total: a.runtime.project?.total }, byCitizen: { atlas: { placed: a.fx.stats.placed.length, logs: logsDug(a), coal: coalDug(a) }, maya: { placed: b.fx.stats.placed.length, logs: logsDug(b), coal: coalDug(b) } }, dup: dupCells([a, b]) }, null, 2));
    expect(isComplete(a), `ticks=${ticks} sessionStatus=${sess?.status} stage=${sess?.stage}; both citizens' buildShelter returned success on the last ticks: ${true}`).toBe(true);
    expect(dupCells([a, b])).toEqual([]);
    const site = a.runtime.project!.site!;
    const audit = auditShelter(a, site, a.runtime.project!.session!.extras ?? []);
    expect(audit.wallMissing.concat(audit.floorMissing, audit.roofMissing)).toEqual([]);
    expect(audit.doorOk).toBe(true);
    const hist = allPlaced([a, b]).reduce<Record<string, number>>((h, p) => ((h[p.name] = (h[p.name] ?? 0) + 1), h), {});
    expect(hist.oak_planks).toBe(42);
    expect(hist.oak_door ?? 0).toBe(2);
    expect(hist.chest ?? 0).toBeLessThanOrEqual(1);
    expect(hist.torch ?? 0).toBeLessThanOrEqual(1);
    for (const c of [a, b]) expect(woodValueOfInventory(c) + woodValueOfPlacements(c), `${c.id} wood ledger`).toBeLessThanOrEqual(4 * logsDug(c) + 1e-9);
    // no second shelter anywhere: only one door pair exists in the whole world
    const doors = [...world.blocks.values()].filter((n) => n.endsWith("_door")).length;
    expect(doors).toBe(2);
  });
});

describe("T7 competing SITE CLAIMS on the shared claim board", () => {
  it("T7.2 [CHARACTERIZATION] the claim board itself is exclusive: once Maya holds the site key, Atlas cannot claim it", async () => {
    const { world } = makeWorld();
    const a = makeCitizen({ world, id: "citizen_atlas", name: "Atlas", trees: [], inventory: [{ name: "oak_planks", count: 60 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }] });
    clearPad(world.blocks);
    const key = cellClaimKey(6, 64, 11);
    expect(a.runtime.claims.tryClaim("construction_site", key, "citizen_maya", 60_000)).toBe(true);
    expect(a.runtime.claims.tryClaim("construction_site", key, "citizen_atlas", 60_000)).toBe(false);
    expect(a.runtime.claims.ownerOf("construction_site", key)).toBe("citizen_maya");
  });

  it("T7.3 [DESIRED, PRE-EXISTING] when Maya already holds a claim on the cell Atlas's shelter occupies, Atlas's buildShelter does NOT place blocks on the claimed site (gifted materials: identical on baseline and candidate)", async () => {
    const { world } = makeWorld();
    const a = makeCitizen({ world, id: "citizen_atlas", name: "Atlas", trees: [], inventory: [{ name: "oak_planks", count: 70 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }] });
    clearPad(world.blocks);
    // let Atlas choose a site (first buildShelter ticks), then Maya claims it before Atlas places the structure
    let site: { x: number; y: number; z: number } | undefined;
    for (let i = 0; i < 6 && !site; i += 1) { await buildTick(a); site = a.runtime.project?.site; }
    expect(site).toBeTruthy();
    const placedBefore = a.fx.stats.placed.length;
    const key = cellClaimKey(site!.x, site!.y, site!.z);
    a.runtime.claims.release("construction_site", key, "citizen_atlas");
    expect(a.runtime.claims.tryClaim("construction_site", key, "citizen_maya", 60_000)).toBe(true);
    for (let i = 0; i < 12; i += 1) await buildTick(a);
    const placedAfter = a.fx.stats.placed.length;
    writeFileSync(join(EVIDENCE, "t7-claim-ignored.json"), JSON.stringify({ site, placedBefore, placedAfter, claimOwner: a.runtime.claims.ownerOf("construction_site", key) }, null, 2));
    expect(placedAfter, "Atlas placed blocks on a site another citizen holds a claim on").toBe(placedBefore);
  });
});

describe("T7 shared-project race with gifted materials (identical fixture on baseline d9acdf5 and candidate ad2f4dd)", () => {
  it("T7.5 [DESIRED, PRE-EXISTING] two citizens with full gifted kits building the SAME project concurrently reach COMPLETE, or one honestly fails; a session must never sit BLOCKED while every tick reports success", async () => {
    const { world } = makeWorld();
    const kit = () => [{ name: "oak_planks", count: 70 }, { name: "oak_door", count: 1 }, { name: "chest", count: 1 }, { name: "torch", count: 1 }];
    const a = makeCitizen({ world, id: "citizen_atlas", name: "Atlas", start: { x: 0.5, y: 64, z: 0.5 }, inventory: kit() });
    const b = makeCitizen({ world, id: "citizen_maya", name: "Maya", start: { x: 1.5, y: 64, z: 0.5 }, inventory: kit(), store: a.store, runtime: a.runtime, dbPath: a.dbPath });
    b.store.upsertCitizen({ id: "citizen_maya", name: "Maya", minecraftUsername: "Maya", createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
    clearPad(world.blocks);
    useDispatchNav([a, b]);
    let silentNoop = 0;
    let lastPlaced = -1;
    let ticks = 0;
    for (; ticks < 120; ticks += 1) {
      const [ra, rb] = await Promise.all([buildTick(a), buildTick(b)]);
      const placedNow = a.runtime.project?.placed ?? 0;
      const blocked = a.runtime.project?.session?.status === "BLOCKED";
      if (ra.success && rb.success && blocked && placedNow === lastPlaced) silentNoop += 1;
      lastPlaced = placedNow;
      if (isComplete(a)) break;
    }
    const sess = a.runtime.project?.session;
    writeFileSync(join(EVIDENCE, "t7-gifted-race.json"), JSON.stringify({ ticks, complete: isComplete(a), sessionStatus: sess?.status, stage: sess?.stage, placed: sess?.placed, total: sess?.total, silentNoopTicks: silentNoop }, null, 2));
    expect(silentNoop, `session ${sess?.status}/${sess?.stage}: ticks that reported success while BLOCKED with no progress`).toBe(0);
  });
});

describe("T7 two citizens, SEPARATE settlement runtimes/stores (two independent projects), same start area, concurrent", () => {
  it("T7.4 footprints never overlap; each completed shelter is whole in the world; no cell placed twice; honest result if one cannot complete", async () => {
    const { world } = makeWorld();
    const a = makeCitizen({ world, id: "citizen_atlas", name: "Atlas", start: { x: 0.5, y: 64, z: 0.5 }, trees: trees(20), ores: coal(8), inventory: [] });
    const b = makeCitizen({ world, id: "citizen_maya", name: "Maya", start: { x: 1.5, y: 64, z: 0.5 }, inventory: [] });
    clearPad(world.blocks, { x: 2, y: 64, z: 2 }, 20, 20);
    for (const o of coal(8)) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
    useDispatchNav([a, b]);
    let ticks = 0;
    for (; ticks < 320; ticks += 1) {
      await Promise.all([tick(a, { nav: false }), tick(b, { nav: false })]);
      if (isComplete(a) && isComplete(b)) break;
    }
    const sa = a.runtime.project?.site;
    const sb = b.runtime.project?.site;
    const res = { ticks, atlas: { complete: isComplete(a), site: sa, extras: a.runtime.project?.session?.extras }, maya: { complete: isComplete(b), site: sb, extras: b.runtime.project?.session?.extras }, dup: dupCells([a, b]) };
    writeFileSync(join(EVIDENCE, "t7-separate-summary.json"), JSON.stringify(res, null, 2));
    expect(res.dup).toEqual([]);
    for (const c of [a, b]) {
      expect(woodValueOfInventory(c) + woodValueOfPlacements(c), `${c.id} ledger`).toBeLessThanOrEqual(4 * logsDug(c) + 1e-9);
      if (isComplete(c)) {
        const audit = auditShelter(c, c.runtime.project!.site!, c.runtime.project!.session!.extras ?? []);
        expect(audit.wallMissing.concat(audit.floorMissing, audit.roofMissing), `${c.id} whole`).toEqual([]);
        expect(audit.doorOk).toBe(true);
      }
    }
    if (sa && sb) {
      const overlap = Math.abs(sa.x - sb.x) < 4 && Math.abs(sa.z - sb.z) < 4;
      expect(overlap, `sites ${JSON.stringify(sa)} / ${JSON.stringify(sb)} overlap`).toBe(false);
    }
    expect(isComplete(a) || isComplete(b), "at least one shelter must complete (no deadlock)").toBe(true);
  });
});
