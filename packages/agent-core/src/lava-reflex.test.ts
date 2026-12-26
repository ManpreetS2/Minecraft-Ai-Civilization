/** What a citizen was doing when lava came, and what it is told afterwards. */
import {
  describeLavaEscape,
  installLavaReflex,
  installModernMovement,
  installSurfaceReflex,
  onLavaEscape,
} from "@civ/minecraft-adapter";
import { field, landWorld } from "@civ/minecraft-adapter/testing/land";
import { lavaServer } from "@civ/minecraft-adapter/testing/lava";
import {
  buildCitizenBulletin,
  createEvent,
  EventBus,
  fail,
  withEventVisibility,
  type SimEvent,
} from "@civ/shared";
import type * as Skills from "@civ/skills";
import { afterEach, expect, it, vi } from "vitest";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import type { CivilizationStore } from "./store.js";

/** An action that keeps the body where it is until it is called off, and then needs a moment to put things back. */
const busy = vi.hoisted(() => vi.fn<(ctx: Skills.SkillContext) => Promise<unknown>>());
vi.mock("@civ/skills", async (original) => ({
  ...(await original<typeof Skills>()),
  attack: busy,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("starts nothing, and says why it stopped, while the reflex still holds the body after the longest wait", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const world = landWorld(
    field(() => undefined),
    [0.5, 64, 0.5],
  );
  const { bot } = world;
  installModernMovement(bot);
  installSurfaceReflex(bot);
  installLavaReflex(bot);
  const body = { position: () => bot.entity.position, getBot: () => bot, nearbyEntities: () => [] };
  const ctx = { bot, body, timeoutMs: 1_000 } as unknown as Skills.SkillContext;
  const plan = { action: "attack", task: "attack", source: "planner", reason: "", goal: "" };
  const run = () =>
    executePlan(ctx, plan as unknown as PlannedTask, {} as CivilizationStore, new EventBus());
  busy.mockReset().mockImplementation(async ({ signal }) => {
    if (!signal!.aborted)
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    return fail("CANCELLED", "stopped", 0, false);
  });
  await pause(800);
  const running = run();
  const begun = new Promise<void>((resolve) =>
    onLavaEscape(bot, () => {
      // From here on no tick comes any more, and the long wait passes at once.
      bot.removeAllListeners("physicsTick");
      vi.useFakeTimers();
      resolve();
    }),
  );
  world.set(2, 64, 0, "lava");
  await begun;
  await vi.advanceTimersByTimeAsync(25_000);
  const stopped = { success: false, code: "INTERRUPTED", retryable: true };
  expect(await running).toMatchObject(stopped);
  const next = run();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await next).toMatchObject(stopped);
  expect(busy).toHaveBeenCalledTimes(1);
  world.close();
}, 20_000);

it("stops for lava, tells the citizen why, and can go on afterwards", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const world = landWorld(
    field(() => undefined),
    [0.5, 64, 0.5],
  );
  const { bot } = world;
  installModernMovement(bot);
  installSurfaceReflex(bot);
  const seen: SimEvent[] = [];
  installLavaReflex(bot, (escape) => {
    const told = withEventVisibility(
      { ...escape, summary: describeLavaEscape(escape) },
      { class: "actor_private" },
    );
    seen.push(createEvent("BodyReflex", told, "citizen_atlas"));
  });
  const lava = lavaServer(world);
  const body = { position: () => bot.entity.position, getBot: () => bot, nearbyEntities: () => [] };
  const ctx = { bot, body, timeoutMs: 1_000 } as unknown as Skills.SkillContext;
  const plan = { action: "attack", task: "attack", source: "planner", reason: "", goal: "" };
  const run = () =>
    executePlan(ctx, plan as unknown as PlannedTask, {} as CivilizationStore, new EventBus());
  busy.mockImplementation(async ({ signal }) => {
    await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    await pause(300);
    return fail("CANCELLED", "stopped", 0, false);
  });

  await pause(200);
  const running = run();
  await pause(600);
  lava.put(2, 64, 0, "lava");
  const result = await running;
  expect(result).toMatchObject({ success: false, code: "INTERRUPTED", retryable: true });
  expect((result as { error: string }).error).toContain("Lava was about to reach 0 64 0");
  expect(seen).toHaveLength(1);

  busy.mockResolvedValueOnce({ success: true, data: {}, durationMs: 0 });
  expect(await run()).toMatchObject({ success: true });
  await pause(5_000);
  expect(lava.burned).toBe(0);
  lava.stop();
  world.close();

  const read = (readerCitizenId: string) =>
    buildCitizenBulletin({
      readerCitizenId,
      events: seen,
      alreadyDeliveredIds: new Set(),
      directory: { communityOf: () => undefined } as never,
    }).text;
  expect(read("citizen_atlas")).toContain("Lava was about to reach 0 64 0; the body walked to");
  expect(read("citizen_maya")).not.toContain("Lava");
}, 20_000);
