/** Smoke test 7: while Atlas drowned, `gather_wood` was started five more times. */
import { EventEmitter } from "node:events";
import { installSurfaceReflex, isSurfacing } from "@civ/minecraft-adapter";
import { EventBus } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { Vec3 } from "vec3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import type { CivilizationStore } from "./store.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function world() {
  let flooded = true;
  const bot = Object.assign(new EventEmitter(), {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    entity: { position: new Vec3(0.5, 60, 0.5), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    inventory: { items: () => [] },
    blockAt: (p: Vec3) =>
      p.y < 60
        ? { name: "stone", boundingBox: "block" }
        : { name: flooded ? "water" : "air", boundingBox: "empty" },
    setControlState: vi.fn(),
    look: vi.fn(async () => undefined),
  });
  installSurfaceReflex(bot as never);
  const tick = (n: number) => {
    for (let i = 0; i < n; i += 1) bot.emit("physicsTick");
  };
  const looked = vi.fn();
  const body = {
    position: () => bot.entity.position,
    getBot: () => bot,
    nearbyEntities: (...args: unknown[]) => {
      looked(...args);
      return [];
    },
  };
  const abort = new AbortController();
  const events = new EventBus();
  const seen: string[] = [];
  events.on((event) => void seen.push(event.type));
  const ctx = { bot, body, signal: abort.signal, timeoutMs: 1_000 } as unknown as SkillContext;
  const plan = { action: "attack", task: "attack", source: "rules", reason: "", goal: "" };
  const run = () =>
    executePlan(ctx, plan as unknown as PlannedTask, {} as CivilizationStore, events);
  return { bot, tick, run, abort, seen, drain: () => void (flooded = false) };
}

it("starts nothing while the body comes up for air, then goes on", async () => {
  const { bot, tick, run, seen, drain } = world();
  tick(25);
  expect(isSurfacing(bot as never)).toBe(true);
  const running = run();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(seen).toEqual([]);
  drain();
  tick(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await running;
  expect(seen[0]).toBe("ActionStarted");
});

it("gives up its turn, having started nothing, when the body stays in the water or is told to stop", async () => {
  const { tick, run, seen, abort } = world();
  tick(25);
  const running = run();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await running).toMatchObject({ success: false, code: "INTERRUPTED", retryable: true });
  const next = run();
  abort.abort();
  expect(await next).toMatchObject({ success: false, code: "CANCELLED" });
  expect(seen).toEqual([]);
});
