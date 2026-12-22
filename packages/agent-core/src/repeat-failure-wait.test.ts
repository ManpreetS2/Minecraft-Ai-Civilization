import { describe, expect, it } from "vitest";
import { EventBus, type BodyObservation, type SettlementState } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { executePlan } from "./executor.js";
import { planCitizen, type LastOutcome, type PlannedTask } from "./planner.js";
import { IDENTICAL_FAILURE_GAP_MS } from "./repeat-failure-wait.js";
import { CivilizationStore } from "./store.js";
import { lastOutcomeFrom } from "./task-recovery.js";

/** A plan that fails at once, the same way every time. */
const blocked = (reason: string): PlannedTask => ({
  goal: "build_shelter",
  task: "build_shelter",
  action: "blocked",
  source: "planner",
  reason,
  priority: 1,
});

const context = (signal?: AbortSignal) =>
  ({
    citizenId: "citizen_atlas",
    bot: { inventory: { items: () => [] } },
    signal,
  }) as unknown as SkillContext;

async function timed(ctx: SkillContext, plan: PlannedTask) {
  const store = new CivilizationStore(":memory:");
  const started = Date.now();
  try {
    const result = await executePlan(ctx, plan, store, new EventBus());
    return { result, ms: Date.now() - started };
  } finally {
    store.close();
  }
}

describe("identical action failures", () => {
  it("waits before reporting the same failure again, and only then", async () => {
    const ctx = context();
    expect((await timed(ctx, blocked("no planks"))).ms).toBeLessThan(200);
    expect((await timed(ctx, blocked("no planks"))).ms).toBeGreaterThanOrEqual(
      IDENTICAL_FAILURE_GAP_MS - 50,
    );
    // A different failure, or another citizen, is not held up.
    expect((await timed(ctx, blocked("no door"))).ms).toBeLessThan(200);
    expect((await timed(context(), blocked("no door"))).ms).toBeLessThan(200);
  }, 10_000);

  it("does not wait when the attempts are already far enough apart", async () => {
    const ctx = context();
    await timed(ctx, blocked("no planks"));
    await new Promise((resolve) => setTimeout(resolve, IDENTICAL_FAILURE_GAP_MS + 50));
    expect((await timed(ctx, blocked("no planks"))).ms).toBeLessThan(200);
  }, 10_000);

  it("stops waiting when the action is cancelled", async () => {
    const abort = new AbortController();
    const ctx = context(abort.signal);
    await timed(ctx, blocked("no planks"));
    setTimeout(() => abort.abort(), 20);
    expect((await timed(ctx, blocked("no planks"))).ms).toBeLessThan(200);
  }, 10_000);

  it("leaves the result and the citizen's next choice unchanged", async () => {
    const plan = blocked("no planks");
    const settlement: SettlementState = {
      id: "s",
      name: "S",
      food: 0,
      wood: 0,
      stone: 0,
      beds: 0,
      housingCapacity: 0,
      tools: 0,
      shelterComplete: false,
      needs: ["NEED_HOUSING"],
    };
    const observation: BodyObservation = {
      username: "Atlas",
      connected: true,
      spawned: true,
      health: 20,
      food: 20,
      inventory: [],
      players: [],
      nearby: [],
    };
    const choose = (lastOutcome: LastOutcome) =>
      planCitizen({
        citizenId: "citizen_atlas",
        observation,
        settlement,
        assignedNeeds: ["NEED_HOUSING"],
        workRole: "build",
        lastOutcome,
      });

    // Held up: the same citizen twice in a row. Not held up: a fresh body each time.
    const ctx = context();
    const first = (await timed(ctx, plan)).result;
    const held = (await timed(ctx, plan)).result;
    const free = (await timed(context(), plan)).result;
    expect(held).toEqual(free);
    const after = lastOutcomeFrom(plan, first);
    expect(choose(lastOutcomeFrom(plan, held, after))).toEqual(
      choose(lastOutcomeFrom(plan, free, after)),
    );
  }, 10_000);
});
