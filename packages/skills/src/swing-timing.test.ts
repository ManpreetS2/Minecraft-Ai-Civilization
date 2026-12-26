/** A blow counts in full only when the weapon has recharged and the mob can be hurt again. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { attackHostile } from "./combat.js";
import type { SkillContext } from "./context.js";

afterEach(() => void vi.useRealTimers());

/** A fight that lasts `ms`, and when each blow fell. */
async function fight(held: string | undefined, ms = 10_000, signal?: AbortSignal) {
  vi.useFakeTimers();
  const zombie = { id: 2, name: "zombie", position: new Vec3(2, 64, 0) };
  const self = { id: 1, position: new Vec3(0, 64, 0) };
  const start = Date.now();
  const blows: number[] = [];
  const bot = {
    entity: self,
    entities: { 1: self, 2: zombie },
    health: 20,
    heldItem: held ? { name: held } : null,
    inventory: { items: () => [] },
    lookAt: async () => undefined,
    attack: () => void blows.push(Date.now() - start),
  };
  const ctx = {
    bot,
    signal,
    body: { trackEntity: () => {}, clearTrackedEntity: () => {} },
  } as unknown as SkillContext;
  let endedAt = 0;
  const result = attackHostile(ctx, ["zombie"], { stopAtHealth: 6, timeoutMs: ms }).then((r) => {
    endedAt = Date.now() - start;
    return r;
  });
  return { bot, blows, result, ended: () => endedAt };
}

describe("time between blows at a hostile mob", () => {
  it.each([
    ["wooden_sword", 625],
    ["stone_axe", 1_250],
    ["iron_axe", 1_111],
    ["wooden_pickaxe", 833],
    // Its own recharge is shorter, but the mob takes nothing for half a second.
    [undefined, 500],
  ])("is long enough for %s, and hardly longer", async (held, recharge) => {
    const t = await fight(held);
    await vi.advanceTimersByTimeAsync(11_000);
    await t.result;
    const gaps = t.blows.slice(1).map((at, i) => at - t.blows[i]!);
    expect(gaps.length).toBeGreaterThan(5);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(recharge);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(recharge + 50);
  });

  it("still ends the fight at once when health falls or it is stopped", async () => {
    const hurt = await fight("stone_axe");
    await vi.advanceTimersByTimeAsync(100);
    hurt.bot.health = 5;
    await vi.advanceTimersByTimeAsync(100);
    expect(await hurt.result).toMatchObject({ code: "ATTACK_FAILED" });
    expect(hurt.ended()).toBeLessThanOrEqual(200);

    const stop = new AbortController();
    const stopped = await fight("stone_axe", 10_000, stop.signal);
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(await stopped.result).toMatchObject({ code: "CANCELLED" });
    expect(stopped.blows).toHaveLength(1);
  });
});
