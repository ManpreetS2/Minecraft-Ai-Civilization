import { describe, expect, it } from "vitest";
import { CivilizationStore } from "../../../packages/agent-core/src/store.js";
import { BASIC_SHELTER_ID, getBlueprint } from "../../../packages/minecraft-knowledge/src/index.js";
import { createIndependentOfflineRuntime } from "../../../apps/orchestrator/src/independent-offline-runtime.js";
import { audit, boot, note, startShelter } from "./harness.js";

const tally = (rows: string[]) => JSON.stringify(rows.reduce<Record<string, number>>((m, r) => ((m[r] = (m[r] ?? 0) + 1), m), {}));

describe("X: shelter ownership meets planning (community mode, production AgentManager)", () => {
  it("XS-1 a teammate who does not own the community shelter is not locked into endlessly refused buildShelter while it is being built", async () => {
    const w = await boot(); const mate = w.mate!;
    try {
      await startShelter(w); w.seedTimber(mate.record.id);
      const rows: string[] = []; for (let i = 0; i < 16; i++) { await w.tick(); rows.push(w.outcome(mate)); }
      note(`XS-1 mate over 16 ticks ${tally(rows)} placed=${w.fx(mate.record.id).stats.placed.length}`);
      expect(w.fx(mate.record.id).stats.placed.filter((b) => b.name !== "crafting_table"), "safety: a non-owner places no shelter blocks (its own utility table is legitimate)").toEqual([]);
      expect(rows.filter((r) => /^buildShelter.*ACCESS_DENIED/.test(r)).length, "the same refused action was re-selected").toBeLessThanOrEqual(3);
    } finally { await w.demo.close(); }
  });

  it("XS-2 after the owner COMPLETES the shelter, the teammate does not keep selecting a refused buildShelter", async () => {
    const w = await boot(); const mate = w.mate!;
    try {
      await startShelter(w);
      for (let i = 0; i < 170 && w.project(w.primary.record.id)?.status !== "COMPLETED"; i++) await w.tick();
      expect(w.project(w.primary.record.id)?.status, "control: owner completes").toBe("COMPLETED");
      w.seedTimber(mate.record.id);
      const rows: string[] = []; for (let i = 0; i < 16; i++) { await w.tick(); rows.push(w.outcome(mate)); }
      note(`XS-2 mate after completion ${tally(rows)}`);
      expect(rows.filter((r) => /^buildShelter.*ACCESS_DENIED/.test(r)).length).toBeLessThanOrEqual(3);
    } finally { await w.demo.close(); }
  });

  it("XS-3 control: with no owned shelter, a citizen in a treeless place can pursue a model-chosen alternative", async () => {
    const w = await boot("one_citizen");
    try {
      const rows: string[] = []; for (let i = 0; i < 6; i++) { await w.modelTick(w.primary.record.id, { goal: "gather_wood" }); rows.push(w.outcome(w.primary)); }
      note(`XS-3 no project ${tally(rows)}`);
      expect(rows.some((r) => r.startsWith("mineBlock[llm]"))).toBe(true);
    } finally { await w.demo.close(); }
  });

  it("XS-4 an owned shelter that keeps failing does not permanently override the citizen's model-chosen alternative", async () => {
    const w = await boot("one_citizen"); const id = w.primary.record.id;
    try {
      await w.modelTick(id, { goal: "build_shelter" });
      expect(w.project(id)?.ownerCitizenId, "setup: ownership is persisted even though nothing can be built").toBe(id);
      for (let i = 0; i < 4; i++) await w.tick();
      const before = w.prompts.length; const rows: string[] = [];
      for (let i = 0; i < 12; i++) { await w.modelTick(id, { goal: "gather_food" }); rows.push(w.outcome(w.primary)); }
      const feedback = w.prompts.slice(before).filter((p) => /Previous action: buildShelter.*failed/.test(p.text)).length;
      note(`XS-4 owner, failing build, model asks gather_food x12: ${tally(rows)} prompts-reporting-build-failure=${feedback} placed=${w.project(id)?.placed ?? 0}`);
      expect(rows.some((r) => r.startsWith("gatherFood[llm]")), "the model's choice never executed").toBe(true);
    } finally { await w.demo.close(); }
  });

  it("XS-5 control: hunger still interrupts an owned shelter; the citizen eats gathered food, then resumes the same site", async () => {
    const w = await boot(); const id = w.primary.record.id;
    try {
      w.fx(id).bot.food = 6; await w.tick(); expect(w.fx(id).count("sweet_berries"), "setup: gathered").toBe(2);
      w.fx(id).bot.food = 20;
      const p = await startShelter(w); const placed = w.fx(id).stats.placed.length;
      w.fx(id).bot.food = 6; await w.tick();
      note(`XS-5 hungry tick ${w.outcome(w.primary)} food=${w.fx(id).bot.food} berries=${w.fx(id).count("sweet_berries")}`);
      expect(w.primary.lastPlan?.action).toBe("eatFood"); expect(w.primary.lastOutcome?.success).toBe(true); expect(w.fx(id).stats.placed).toHaveLength(placed);
      w.fx(id).bot.food = 20; await w.tick();
      expect(w.primary.lastPlan?.action).toBe("buildShelter"); expect(w.project(id)?.site).toEqual(p.site);
    } finally { await w.demo.close(); }
  });

  it("XS-6 membership moves mid-build: the former owner no longer writes to the old community's project or footprint", async () => {
    const w = await boot(); const id = w.primary.record.id; const mate = w.mate!;
    try {
      const p = await startShelter(w); const old = w.community(id)!; const next = w.community(w.rivals[0]!.record.id)!;
      const row = () => (w.demo.store.db.prepare("SELECT project_json FROM community_construction_projects WHERE community_id = ?").get(old) as { project_json: string }).project_json;
      const before = row(); const n0 = w.fx(id).stats.placed.length;
      w.demo.store.removeCommunityMember(old, id, audit); w.demo.store.addCommunityMember(next, id, audit);
      const rows: string[] = []; for (let i = 0; i < 12; i++) { await w.tick(); rows.push(w.outcome(w.primary)); }
      const mateRows: string[] = []; w.seedTimber(mate.record.id); for (let i = 0; i < 8; i++) { await w.tick(); mateRows.push(w.outcome(mate)); }
      const q = w.project(id); const placed = w.fx(id).stats.placed.slice(n0).filter((b) => b.name !== "crafting_table");
      const fp = getBlueprint(BASIC_SHELTER_ID)!.footprint; const span = Math.max(fp.width, fp.depth);
      const inOld = placed.filter((b) => b.position.x >= p.site!.x && b.position.x < p.site!.x + span && b.position.z >= p.site!.z && b.position.z < p.site!.z + span);
      note(`XS-6 mover ${tally(rows)} new-community project owner=${q?.ownerCitizenId ?? "none"} site=${JSON.stringify(q?.site ?? null)} old site=${JSON.stringify(p.site)} span=${span} placed-in-old-footprint=${inOld.length}`);
      note(`XS-6 remaining member ${tally(mateRows)} | old project owner=${JSON.parse(row()).ownerCitizenId} (departed; orphaned project)`);
      await w.modelTick(mate.record.id, { goal: "build_shelter" });
      note(`XS-6 remaining member asked to build: ${w.outcome(mate)} (observation only: no takeover contract exists)`);
      expect(row(), "old community project row written after the owner left").toBe(before);
      expect(inOld).toEqual([]);
    } finally { await w.demo.close(); }
  });
});

describe("F: feedback, persistence and truthfulness", () => {
  it("XF-1 a cancelled action is fed back as a failure, never as success, and writes nothing after cancellation", async () => {
    const w = await boot(); const id = w.primary.record.id;
    try {
      w.fx(id).bot.food = 6;
      await w.tick([], false); w.primary.abort!.abort(); await w.settle();
      const items = w.fx(id).totalItems();
      note(`XF-1 ${w.outcome(w.primary)} items=${items}`);
      expect(w.primary.lastOutcome?.success).toBe(false);
      await new Promise((r) => setTimeout(r, 1200)); expect(w.fx(id).totalItems()).toBe(items);
      const before = w.prompts.length; w.replies.set(id, { goal: "observe" }); await w.tick([id]);
      const mine = w.prompts.slice(before).find((p) => p.id === id)!;
      const line = mine.text.split("\n").find((l) => l.startsWith("Previous action:"));
      note(`XF-1 prompt line: ${line}`);
      expect(line).toMatch(/\(failed/);
    } finally { await w.demo.close(); }
  });

  it("XF-2 a model reply that asserts success cannot change the recorded outcome or the next feedback", async () => {
    const w = await boot("one_citizen"); const id = w.primary.record.id;
    try {
      await w.modelTick(id, { goal: "gather_wood", success: true, complete: true, lastAction: { action: "mineBlock", success: true }, lastOutcome: { success: true } });
      expect(w.primary.lastOutcome).toMatchObject({ action: "mineBlock", success: false });
      const before = w.prompts.length; await w.tick([id]);
      expect(w.prompts.slice(before)[0]!.text).toMatch(/Previous action: mineBlock \[gather_wood\] \(failed/);
      expect(w.fx(id).totalItems()).toBe(0);
    } finally { await w.demo.close(); }
  });

  it("XF-3 outcomes persist across a manager restart and each citizen is told only its own", async () => {
    const w = await boot(); const [a, b] = [w.primary, w.rivals[0]!]; let again: ReturnType<typeof createIndependentOfflineRuntime> | undefined;
    try {
      w.fx(a.record.id).bot.food = 6; await w.tick(); // A (hungry) and B (not) end with distinguishable outcomes
      const saved = { ...a.lastOutcome! }; const savedB = { ...b.lastOutcome! };
      expect(saved.action).toBe("gatherFood"); expect(savedB.action).not.toBe("gatherFood");
      const dbPath = w.demo.store.db.name;
      await w.demo.manager.stop(); if (w.demo.store.isOpen()) w.demo.store.close();
      w.demo.args.store = new CivilizationStore(dbPath);
      const seen: Array<{ id: string; text: string }> = [];
      w.demo.args.script = (id, context) => { seen.push({ id, text: context?.promptText ?? "" }); return { goal: "observe" }; };
      const stale = createIndependentOfflineRuntime(w.demo.args);
      await expect(stale.manager.start(undefined, { deferTicks: true }), "control: the stopped run's approval stays revoked").rejects.toThrow(/approval revoked/i);
      await stale.manager.stop().catch(() => undefined); if (w.demo.args.store.isOpen()) w.demo.args.store.close();
      w.demo.args.store = new CivilizationStore(dbPath);
      const runId = "c1-r24-restart-run";
      w.demo.args.config = { ...w.demo.args.config, SIM_RUN_ID: runId };
      w.demo.args.simulatedApproval = { ...w.demo.args.simulatedApproval!, runId, ownerApprovalReference: "offline-c1-r24-restart", expiresAt: new Date(Date.now() + 120_000).toISOString() };
      again = createIndependentOfflineRuntime(w.demo.args); await again.manager.start(undefined, { deferTicks: true });
      const list = again.manager.list(); for (const c of list) c.lastLlmAt = [a.record.id, b.record.id].includes(c.record.id) ? 0 : Date.now();
      const restored = list.find((c) => c.record.id === a.record.id)!;
      expect(restored.lastOutcome).toMatchObject({ action: saved.action, success: saved.success });
      await again.manager["tick"](); await new Promise((r) => setTimeout(r, 1500));
      const lineOf = (id: string) => seen.find((p) => p.id === id)?.text.split("\n").find((l) => l.startsWith("Previous action:"));
      note(`XF-3 after restart A="${lineOf(a.record.id)}" B="${lineOf(b.record.id)}"`);
      expect(lineOf(a.record.id)).toContain(`Previous action: ${saved.action}`); expect(lineOf(b.record.id)).toContain(`Previous action: ${savedB.action}`);
      expect(lineOf(b.record.id)).not.toContain(saved.action); expect(lineOf(a.record.id)).not.toContain(savedB.action);
    } finally { await again?.manager.stop(); if (w.demo.args.store.isOpen()) w.demo.args.store.close(); await w.demo.close(); }
  });

  it("XF-4 completion accounting: blocks destroyed during construction are never counted into a COMPLETED shelter", async () => {
    const w = await boot(); const id = w.primary.record.id;
    try {
      await startShelter(w);
      for (let i = 0; i < 80 && (w.project(id)?.placed ?? 0) < 20; i++) await w.tick();
      const planks = w.fx(id).stats.placed.filter((b) => b.name.endsWith("_planks")).slice(2, 7);
      for (const b of planks) w.demo.world.blocks.set(`${b.position.x},${b.position.y},${b.position.z}`, "air");
      for (let i = 0; i < 200 && w.project(id)?.status !== "COMPLETED"; i++) await w.tick();
      const p = w.project(id)!; const holes = planks.filter((b) => (w.demo.world.blocks.get(`${b.position.x},${b.position.y},${b.position.z}`) ?? "air") === "air").length;
      note(`XF-4 removed=${planks.length} status=${p.status} placed=${p.placed}/${p.total} holes=${holes} last=${w.outcome(w.primary)}`);
      expect(planks.length).toBe(5);
      expect(p.status === "COMPLETED" && holes > 0, "COMPLETED with missing blocks").toBe(false);
    } finally { await w.demo.close(); }
  });
});

describe("G: shared request gate and conservation", () => {
  it("XG-1 four citizens share one request budget: never more than 20 transport calls, and citizens keep acting after exhaustion", async () => {
    const w = await boot();
    try {
      const ids = w.citizens.map((c) => c.record.id);
      for (let i = 0; i < 12; i++) await w.tick(ids);
      note(`XG-1 transport calls=${w.prompts.length} per citizen ${tally(w.prompts.map((p) => p.id))}`);
      expect(w.prompts.length).toBeLessThanOrEqual(20); expect(w.prompts.length).toBeGreaterThanOrEqual(ids.length);
      for (const c of w.citizens) expect(c.lastPlan?.action).toBeTruthy();
    } finally { await w.demo.close(); }
  });

  it.each(["one_citizen", "one_v_one", "two_v_two"] as const)("XG-2 %s: gathering and eating conserve items (nothing appears without leaving the world)", async (mode) => {
    const w = await boot(mode);
    try {
      for (const c of w.citizens) { w.fx(c.record.id).bot.food = 6; expect(w.fx(c.record.id).totalItems()).toBe(0); }
      const bushes = () => [...w.demo.world.blocks.values()].filter((v) => v === "sweet_berry_bush").length; const start = bushes();
      await w.tick();
      const held = w.citizens.reduce((n, c) => n + w.fx(c.record.id).count("sweet_berries"), 0);
      const digs = w.citizens.reduce((n, c) => n + w.fx(c.record.id).stats.digs.length, 0);
      note(`XG-2 ${mode} bushes ${start}->${bushes()} digs=${digs} berries=${held} ground=${w.demo.world.dropped.length}`);
      expect(digs).toBe(w.citizens.length); expect(held).toBe(2 * w.citizens.length); expect(start - bushes()).toBeLessThanOrEqual(digs);
      await w.tick(); for (const c of w.citizens) expect(w.fx(c.record.id).count("sweet_berries")).toBe(1);
    } finally { await w.demo.close(); }
  });
});
