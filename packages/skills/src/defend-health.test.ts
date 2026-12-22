/** A fight that does not start for low health says that, not that the target got away. */
import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { attackHostile } from "./combat.js";
import type { SkillContext } from "./context.js";

describe("attackHostile at critical health", () => {
  it("fails for health, without a swing", async () => {
    const zombie = { id: 2, name: "zombie", position: new Vec3(2, 64, 0) };
    const self = { id: 1, position: new Vec3(0, 64, 0) };
    const attack = vi.fn();
    const ctx = {
      bot: {
        entity: self,
        entities: { 1: self, 2: zombie },
        health: 5,
        inventory: { items: () => [] },
        attack,
      },
      body: { trackEntity: () => {}, clearTrackedEntity: () => {} },
    } as unknown as SkillContext;
    const result = await attackHostile(ctx, ["zombie"], { stopAtHealth: 6 });
    expect(result).toMatchObject({ success: false, code: "ATTACK_FAILED" });
    expect(attack).not.toHaveBeenCalled();
  });
});
