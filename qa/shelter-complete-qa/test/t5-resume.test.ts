/**
 * QA T5/T6: cancellation, restart and resume of the empty-start shelter build. Accounting must stay exact across interruptions:
 * no block placed twice, no re-crafted door/chest/torch, no coal re-mined after lighting was dropped, no fabricated item.
 */
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { EventBus } from "@civ/shared";
import { SettlementRuntime } from "../../../packages/agent-core/src/settlement-runtime.js";
import { EVIDENCE, openStore, auditShelter, buildTick, cleanupRig, clearPad, coal, coalDug, isComplete, logsDug, makeCitizen, makeWorld, restart, runUntil, tick, trees, woodValueOfInventory, woodValueOfPlacements, type Citizen } from "./support/rig.js";

mkdirSync(EVIDENCE, { recursive: true });
afterAll(() => cleanupRig());

function setup(withCoal: boolean): Citizen {
  const { world } = makeWorld();
  const ores = withCoal ? coal(6) : [];
  const c = makeCitizen({ world, trees: trees(16), ores, inventory: [] });
  clearPad(world.blocks);
  for (const o of ores) world.blocks.set(`${o.x},${o.y},${o.z}`, o.block);
  return c;
}

function noDuplicatePlacements(c: Citizen): string[] {
  const seen = new Map<string, number>();
  for (const p of c.fx.stats.placed) {
    const k = `${p.position.x},${p.position.y},${p.position.z}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([k, n]) => `${k} x${n}`);
}

describe("T5 cancellation", () => {
  it("T5.1 abort during procurement and again mid-build: nothing new is placed while aborted, progress never decreases, the build then resumes to a verified COMPLETE", async () => {
    const c = setup(true);
    // phase A: abort while still gathering (before any block placed)
    const ac0 = new AbortController();
    ac0.abort();
    const r0 = await buildTick(c, ac0.signal);
    expect(r0.success).toBe(false);
    expect(c.fx.stats.placed.length).toBe(0);
    expect(c.store.getSettlement().shelterComplete).toBe(false);
    // phase B: run until something is placed, abort at a few later points
    let lastPlaced = 0;
    for (const target of [4, 20, 40]) {
      await runUntil(c, () => (c.runtime.project?.placed ?? 0) >= target || isComplete(c), 200);
      const before = c.fx.stats.placed.length;
      const placedBefore = c.runtime.project?.placed ?? 0;
      const ac = new AbortController();
      ac.abort();
      const r = await buildTick(c, ac.signal);
      expect(r.success, `abort at placed>=${target} must not report success`).toBe(false);
      expect(c.fx.stats.placed.length, "no placement while aborted").toBe(before);
      expect(c.runtime.project?.placed ?? 0).toBeGreaterThanOrEqual(placedBefore);
      expect(c.store.getSettlement().shelterComplete).toBe(false);
      expect(c.runtime.project?.placed ?? 0).toBeGreaterThanOrEqual(lastPlaced);
      lastPlaced = c.runtime.project?.placed ?? 0;
    }
    await runUntil(c, () => isComplete(c), 220);
    expect(isComplete(c)).toBe(true);
    const audit = auditShelter(c, c.runtime.project!.site!, c.runtime.project!.session!.extras ?? []);
    expect(audit.wallMissing.concat(audit.floorMissing, audit.roofMissing)).toEqual([]);
    expect(audit.doorOk).toBe(true);
    expect(noDuplicatePlacements(c)).toEqual([]);
    expect(woodValueOfInventory(c) + woodValueOfPlacements(c)).toBeLessThanOrEqual(4 * logsDug(c) + 1e-9);
  });
});

describe("T5 restart and resume", () => {
  it("T5.2 three process restarts (early, mid-build, at the last stages): same site, same session, every cell placed exactly once, exactly one door item / chest / torch placed, COMPLETE verified in the world", async () => {
    let c = setup(true);
    const sites: string[] = [];
    const ids: string[] = [];
    const restartAt = [8, 30, 50];
    for (const target of restartAt) {
      await runUntil(c, () => (c.runtime.project?.placed ?? 0) >= target || isComplete(c), 200);
      const before = { placed: c.runtime.project?.placed ?? 0, site: c.runtime.project?.site, id: c.runtime.project?.session?.instanceId };
      if (isComplete(c)) break;
      c = restart(c);
            await tick(c);
      const after = c.runtime.project;
      expect(after?.site, "same site after restart").toEqual(before.site);
      expect(after?.session?.instanceId, "same build session after restart").toBe(before.id);
      expect(after?.placed ?? 0, "progress not reset to zero by restart").toBeGreaterThanOrEqual(before.placed);
      sites.push(JSON.stringify(after?.site));
      ids.push(after?.session?.instanceId ?? "");
    }
    await runUntil(c, () => isComplete(c), 220);
    expect(isComplete(c)).toBe(true);
    expect(new Set(sites).size).toBeLessThanOrEqual(1);
    expect(new Set(ids).size).toBeLessThanOrEqual(1);
    const hist = c.fx.stats.placed.reduce<Record<string, number>>((h, p) => ((h[p.name] = (h[p.name] ?? 0) + 1), h), {});
    writeFileSync(join(EVIDENCE, "t5-restart-hist.json"), JSON.stringify({ hist, logsDug: logsDug(c), coalDug: coalDug(c), dup: noDuplicatePlacements(c) }, null, 2));
    expect(noDuplicatePlacements(c)).toEqual([]);
    expect(hist.oak_planks).toBe(42);
    expect((hist.oak_door ?? 0)).toBe(2);
    expect(hist.chest ?? 0).toBe(1);
    expect(hist.torch ?? 0).toBe(1);
    expect(woodValueOfInventory(c) + woodValueOfPlacements(c)).toBeLessThanOrEqual(4 * logsDug(c) + 1e-9);
    const audit = auditShelter(c, c.runtime.project!.site!, c.runtime.project!.session!.extras ?? []);
    expect(audit.ok).toBe(true);
  });

  it("T5.3 no-coal shelter: a restart AFTER lighting was dropped does not bring lighting back, mines no coal, crafts no torch", async () => {
    let c = setup(false);
    await runUntil(c, () => !(c.runtime.project?.session?.extras ?? ["lighting"]).includes("lighting") || isComplete(c), 220);
    const dropped = !(c.runtime.project?.session?.extras ?? ["lighting"]).includes("lighting");
    expect(dropped || isComplete(c), "lighting must be dropped honestly before/at completion").toBe(true);
    if (!isComplete(c)) {
      c = restart(c);
      await tick(c);
      expect(c.runtime.project?.session?.extras ?? []).not.toContain("lighting");
      await runUntil(c, () => isComplete(c), 220);
    }
    expect(isComplete(c)).toBe(true);
    expect(c.runtime.project?.session?.extras ?? []).not.toContain("lighting");
    expect(coalDug(c)).toBe(0);
    expect(c.fx.stats.craftCalls.some((x) => x.result === "torch")).toBe(false);
    expect(auditShelter(c, c.runtime.project!.site!, ["chest"]).torchesInShelter).toEqual([]);
    expect(noDuplicatePlacements(c)).toEqual([]);
  });

  it("T5.4 restart of an ALREADY COMPLETE shelter is idempotent: no new placement, no new crafting, still complete", async () => {
    let c = setup(true);
    await runUntil(c, () => isComplete(c), 260);
    expect(isComplete(c)).toBe(true);
    const placed = c.fx.stats.placed.length;
    const crafts = c.fx.stats.craftCalls.length;
    const inv = JSON.stringify(c.fx.bot.inventory.items().map((i) => [i.name, i.count]).sort());
    c = restart(c);
    for (let i = 0; i < 3; i += 1) await tick(c);
    expect(c.store.getSettlement().shelterComplete).toBe(true);
    expect(c.fx.stats.placed.length).toBe(placed);
    expect(c.fx.stats.craftCalls.length).toBe(crafts);
    expect(JSON.stringify(c.fx.bot.inventory.items().map((i) => [i.name, i.count]).sort())).toBe(inv);
  });

  it("T5.5 [CHARACTERIZATION, PRE-EXISTING, not the production start path] a restart WITHOUT AgentManager's project hydration (bare executePlan on a fresh runtime) abandons the persisted partial shelter and starts a new project at a new site", async () => {
    let c = setup(true);
    await runUntil(c, () => (c.runtime.project?.placed ?? 0) >= 8, 200);
    const before = c.runtime.project!.site;
    c.store.close();
    const store = openStore(c.dbPath, c.id, c.name);
    c = { ...c, store, runtime: new SettlementRuntime(), events: new EventBus() }; // NO hydration
    await tick(c);
    writeFileSync(join(EVIDENCE, "t5-unhydrated-restart.json"), JSON.stringify({ before, after: c.runtime.project?.site, persistedProjectJsonPresent: Boolean(store.getSettlement().projectJson) }, null, 2));
    expect(c.runtime.project?.site).not.toEqual(before);
  });
});
