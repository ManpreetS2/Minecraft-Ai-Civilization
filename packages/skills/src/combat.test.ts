import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { attackHostile, huntAnimal } from "./combat.js";
import type { SkillContext } from "./context.js";

function vec(x: number, y: number, z: number): Vec3 {
  return new Vec3(x, y, z);
}

function combatCtx(over: {
  entities?: Record<number, { id: number; name: string; position: Vec3; health?: number; isValid?: boolean }>;
  attack?: (entity: { id: number }) => void;
  onTrack?: () => void;
}): { ctx: SkillContext; attacks: number[]; tracked: string[] } {
  const attacks: number[] = [];
  const tracked: string[] = [];
  const origin = vec(0.5, 64, 0.5);
  const entities = over.entities ?? {};
  const bot = {
    health: 20,
    heldItem: { name: "wooden_sword" },
    entity: { position: origin },
    entities,
    inventory: { items: () => [], slots: Array(46).fill(null) },
    lookAt: async () => undefined,
    attack(entity: { id: number }) {
      attacks.push(entity.id);
      over.attack?.(entity);
    },
  };
  const ctx = {
    bot: bot as unknown as Bot,
    timeoutMs: 50,
    body: {
      trackEntity: () => {
        tracked.push("track");
        over.onTrack?.();
      },
      clearTrackedEntity: () => {
        tracked.push("clear");
      },
    },
  } as unknown as SkillContext;
  return { ctx, attacks, tracked };
}

describe("combat live-entity narrowing", () => {
  it("attacks the live hostile entity and reports death without calling it out of range", async () => {
    const zombie = { id: 7, name: "zombie", position: vec(1.2, 64, 0.8), health: 8, isValid: true };
    const { ctx, attacks } = combatCtx({
      entities: { 7: zombie },
      attack() {
        zombie.health = 0;
        zombie.isValid = false;
      },
    });
    const result = await attackHostile(ctx, ["zombie"], { collect: false, timeoutMs: 50 });
    expect(attacks).toEqual([7]);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("killed zombie should succeed");
    expect(result.data.killed).toBe(true);
    expect(result.data.target).toBe("zombie");
  });

  it("fails ENTITY_REMOVED when the tracked hostile vanishes from the entity map", async () => {
    const zombie = { id: 7, name: "zombie", position: vec(1.2, 64, 0.8), health: 8, isValid: true };
    const entities: Record<number, typeof zombie> = { 7: zombie };
    const { ctx, attacks } = combatCtx({
      entities,
      onTrack() {
        delete entities[7];
      },
    });
    const result = await attackHostile(ctx, ["zombie"], { collect: false, timeoutMs: 50 });
    expect(attacks).toEqual([]);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("missing hostile should fail");
    expect(result.code).toBe("ENTITY_REMOVED");
    expect(result.error).toContain("not out of range");
  });
});

describe("huntAnimal attributed-drop gate", () => {
  it("refuses before track, move, or attack when collectHuntDrop is missing", async () => {
    const cow = { id: 9, name: "cow", position: vec(1.2, 64, 0.8), health: 8, isValid: true };
    const entities: Record<number, typeof cow> = { 9: cow };
    const { ctx, attacks, tracked } = combatCtx({ entities });
    const result = await huntAnimal(ctx, "cow");
    expect(attacks).toEqual([]);
    expect(tracked).toEqual([]);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("missing collectHuntDrop must fail closed");
    expect(result.code).toBe("COMMAND_UNAVAILABLE");
    expect(result.retryable).toBe(false);
    expect(entities[9]).toBeDefined();
  });

  it("stops a capable hunt after cancellation on the first attack", async () => {
    const cow = { id: 9, name: "cow", position: vec(1.2, 64, 0.8), health: 8, isValid: true };
    const controller = new AbortController();
    const { ctx, attacks } = combatCtx({ entities: { 9: cow }, attack: () => controller.abort() });
    ctx.signal = controller.signal;
    let collections = 0;
    ctx.body.collectHuntDrop = async () => { collections += 1; return 0; };
    expect(await huntAnimal(ctx, "cow")).toMatchObject({ success: false, code: "CANCELLED" });
    expect(attacks).toEqual([9]);
    expect(collections).toBe(0);
  });

  it("does not equip or attack when hunt is cancelled before the capability gate resolves movement", async () => {
    const cow = { id: 9, name: "cow", position: vec(1.2, 64, 0.8), health: 8, isValid: true };
    const controller = new AbortController();
    controller.abort();
    const { ctx, attacks } = combatCtx({ entities: { 9: cow } });
    ctx.signal = controller.signal;
    const result = await huntAnimal(ctx, "cow");
    expect(attacks).toEqual([]);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("cancelled hunt must not succeed");
    expect(result.code).toBe("CANCELLED");
  });
});
