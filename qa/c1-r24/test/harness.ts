import { vi } from "vitest";
import { composeV1DemoRoster } from "@civ/shared";
import type { SettlementProject } from "@civ/agent-core";
import { createV1OfflineDemo } from "../../../apps/orchestrator/src/v1-offline-demo.js";

/**
 * Round 24 cross-feature harness (QA only). The PRODUCTION AgentManager, planner, executor, action boundary, stores and request gate,
 * with the candidate's own offline simulated bodies, simulated world and scripted model transports. Nothing here is real Minecraft or a real model.
 */
export const note = (s: string) => { process.stderr.write(`X24 ${s}\n`); };
export const audit = { actor: "orchestrator-config" as const, reason: "c1-r24 acceptance fixture" };
export type Reply = { goal: string } & Record<string, unknown>;

export async function boot(mode: "one_citizen" | "one_v_one" | "two_v_two" = "two_v_two") {
  const roster = composeV1DemoRoster({ mode, executionKind: "offline_simulation" });
  if (!roster.ok) throw new Error(roster.errors.join("; "));
  const demo = createV1OfflineDemo(roster.composition);
  const prompts: Array<{ id: string; text: string }> = [];
  const replies = new Map<string, Reply>();
  demo.args.script = (id, context) => { prompts.push({ id, text: context?.promptText ?? "" }); return replies.get(id) ?? { goal: "observe" }; };
  await demo.manager.start(undefined, { deferTicks: true });
  const citizens = demo.manager.list();
  const community = (id: string) => demo.store.getCommunityDirectory().communityOf(id);
  const primary = citizens[0]!;
  const mate = citizens.find((c) => c !== primary && community(c.record.id) === community(primary.record.id));
  const rivals = citizens.filter((c) => community(c.record.id) !== community(primary.record.id));
  const fx = (id: string) => demo.bodies.get(id)!.fixture;
  for (const c of citizens) fx(c.record.id).bot.food = 20;
  const seedTimber = (id: string) => {
    const index = citizens.findIndex((c) => c.record.id === id);
    for (let tree = 0; tree < 16; tree++) for (let y = 64; y < 69; y++) demo.world.blocks.set(`${index * 64 + 4 + (tree % 5) * 2},${y},${4 + Math.floor(tree / 5) * 3}`, "oak_log");
    demo.world.blocks.set(`${index * 64 - 2},63,1`, "coal_ore");
  };
  const settle = () => vi.waitFor(() => { if (demo.manager.pendingOps() !== 0) throw new Error("pending"); }, { timeout: 20_000, interval: 10 });
  /** One manager tick. Only the listed citizens are allowed a model request this tick. */
  const tick = async (request: readonly string[] = [], wait = true) => {
    for (const c of citizens) c.lastLlmAt = request.includes(c.record.id) ? 0 : Date.now();
    await demo.manager["tick"]();
    if (wait) await settle();
  };
  /** A model decision is asynchronous: request it, then run the tick that consumes it. */
  const modelTick = async (id: string, reply: Reply) => { replies.set(id, reply); await tick([id]); await tick(); };
  const project = (id: string): SettlementProject | undefined => {
    // The candidate creates this table lazily, on first community construction use.
    if (!demo.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='community_construction_projects'").get()) return undefined;
    const row = demo.store.db.prepare("SELECT project_json FROM community_construction_projects WHERE community_id = ?").get(community(id)) as { project_json: string } | undefined;
    return row ? (JSON.parse(row.project_json) as SettlementProject) : undefined;
  };
  const outcome = (c: (typeof citizens)[number]) => `${c.lastPlan?.action}[${c.lastPlan?.source}]:${c.lastOutcome?.success ? "ok" : c.lastOutcome?.code}`;
  return { demo, citizens, primary, mate, rivals, community, fx, seedTimber, tick, modelTick, settle, project, outcome, prompts, replies };
}
export type World = Awaited<ReturnType<typeof boot>>;

/** Drive the primary citizen until it owns a shelter project with at least one placed block. */
export async function startShelter(w: World) {
  w.seedTimber(w.primary.record.id);
  w.replies.set(w.primary.record.id, { goal: "build_shelter" });
  for (let i = 0; i < 40 && !(w.project(w.primary.record.id)?.placed ?? 0); i++) await w.tick([w.primary.record.id]);
  w.replies.delete(w.primary.record.id);
  const p = w.project(w.primary.record.id);
  if (!p?.placed || p.ownerCitizenId !== w.primary.record.id) throw new Error(`setup: no owned shelter in progress (${JSON.stringify(p)?.slice(0, 200)} ${w.outcome(w.primary)})`);
  return p;
}
