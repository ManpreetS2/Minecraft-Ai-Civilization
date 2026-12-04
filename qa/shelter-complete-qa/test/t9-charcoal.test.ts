/**
 * QA T9: charcoal -> coal substitution in obtainItem must never let a caller believe a REQUESTED item was obtained when it was not.
 * Lighting fuel (torch) legitimately accepts coal; a request for charcoal itself must not be reported as satisfied by coal.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { obtainItem } from "@civ/skills";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { EVIDENCE, coal } from "./support/rig.js";
import { EventBus } from "@civ/shared";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";
import { SettlementRuntime } from "../../../packages/agent-core/src/settlement-runtime.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

mkdirSync(EVIDENCE, { recursive: true });
const rec: Record<string, unknown> = {};
afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));
afterAll(() => writeFileSync(join(EVIDENCE, "t9-charcoal.json"), JSON.stringify(rec, null, 2)));

function fx(inv: Array<{ name: string; count: number }> = [], ores = false) {
  const f = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [{ x: 3, z: 3, height: 4 }], ores: ores ? coal(6).map((o) => ({ ...o, y: 64, x: o.x + 4 })) : [], inventory: [{ name: "wooden_pickaxe", count: 1 }, ...inv] });
  f.ctx.citizenId = "citizen_atlas";
  f.ctx.timeoutMs = 20_000;
  setNavigationBackend(f.nav);
  return f;
}

describe("T9 charcoal -> coal substitution never claims a requested item that was not obtained", () => {
  it("T9.1 [DESIRED] obtainItem('charcoal', 1) with ONE coal in the inventory is not reported as success while the inventory holds zero charcoal", async () => {
    const f = fx([{ name: "coal", count: 1 }]);
    const r = await obtainItem(f.ctx, "charcoal", 1);
    rec["T9.1"] = { success: r.success, data: r.success ? r.data : undefined, charcoal: f.count("charcoal"), coal: f.count("coal") };
    expect(f.count("charcoal")).toBe(0);
    expect(r.success && f.count("charcoal") < 1, `reported success ${JSON.stringify(r.success ? r.data : r)} but charcoal=${f.count("charcoal")}`).toBe(false);
  });

  it("T9.2 [DESIRED] the same through the planner/executor action path an LLM plan would take (obtainItem charcoal): result must not read as 'obtained charcoal'", async () => {
    const f = fx([{ name: "coal", count: 1 }]);
    const dir = mkdtempSync(join(tmpdir(), "t9-"));
    const store = new CivilizationStore(join(dir, "c.sqlite"));
    store.upsertCitizen({ id: "citizen_atlas", name: "Atlas", minecraftUsername: "Atlas", createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
    try {
      const r = await executePlan(f.ctx, { goal: "obtain_item", task: "obtain_item", action: "obtainItem", source: "planner", reason: "qa", priority: 0.5, item: "charcoal", count: 1 }, store, new EventBus(), new SettlementRuntime());
      rec["T9.2"] = { success: r.success, data: r.success ? r.data : undefined, charcoal: f.count("charcoal") };
      expect(r.success && f.count("charcoal") < 1, `executor reported ${JSON.stringify(r.success ? r.data : r)}; charcoal in inventory = ${f.count("charcoal")}`).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("T9.3 [DESIRED] obtainItem('charcoal', 1) with coal ORE reachable and an empty inventory does not end in a false success (mining coal does not make charcoal)", async () => {
    const f = fx([], true);
    const r = await obtainItem(f.ctx, "charcoal", 1);
    rec["T9.3"] = { success: r.success, data: r.success ? r.data : (r as { code?: string }).code, charcoal: f.count("charcoal"), coal: f.count("coal") };
    expect(r.success && f.count("charcoal") < 1, `reported ${JSON.stringify(r.success ? r.data : r)}; coal=${f.count("coal")} charcoal=${f.count("charcoal")}`).toBe(false);
  });

  it("T9.4 no coal, no ore: obtainItem('charcoal') and obtainItem('torch') fail cleanly (no success, nothing fabricated)", async () => {
    const f = fx([], false);
    const a = await obtainItem(f.ctx, "charcoal", 1);
    const b = await obtainItem(f.ctx, "torch", 1);
    rec["T9.4"] = { charcoal: a.success ? "success" : (a as { code?: string }).code, torch: b.success ? "success" : (b as { code?: string }).code };
    expect(a.success).toBe(false);
    expect(b.success).toBe(false);
    expect(f.count("charcoal") + f.count("coal") + f.count("torch")).toBe(0);
  });

  it("T9.5 more requested than substitutable: 1 coal cannot satisfy 2 charcoal", async () => {
    const f = fx([{ name: "coal", count: 1 }]);
    const r = await obtainItem(f.ctx, "charcoal", 2);
    rec["T9.5"] = { success: r.success, charcoal: f.count("charcoal"), coal: f.count("coal") };
    expect(r.success && f.count("charcoal") < 2).toBe(false);
  });

  it("T9.6 legit use: a torch is crafted from coal (no charcoal needed) and the lighting fuel is consumed exactly once", async () => {
    const f = fx([{ name: "coal", count: 1 }, { name: "stick", count: 1 }]);
    const r = await obtainItem(f.ctx, "torch", 1);
    expect(r.success).toBe(true);
    expect(f.count("torch")).toBeGreaterThanOrEqual(1);
    expect(f.count("coal")).toBe(0);
    expect(f.count("charcoal")).toBe(0);
  });

  it("T9.7 obtainItem('coal') itself is unchanged: with ore reachable it mines real coal; with an inventory of charcoal only it does NOT claim coal", async () => {
    const f = fx([], true);
    const r = await obtainItem(f.ctx, "coal", 2);
    expect(r.success).toBe(true);
    expect(f.count("coal")).toBeGreaterThanOrEqual(2);
    const g = fx([{ name: "charcoal", count: 3 }], false);
    const r2 = await obtainItem(g.ctx, "coal", 1);
    expect(r2.success && g.count("coal") < 1, "coal claimed with only charcoal in inventory").toBe(false);
  });
});
