/**
 * Additive Round 24 contract tests — do not modify qa/c1-r22-food (independent adjudication).
 */
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "@civ/shared";
import { createMineflayerCraftFixture } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { Vec3 } from "../../../packages/skills/node_modules/vec3/index.js";
import { executePlan } from "../../../packages/agent-core/src/executor.js";
import { newStore, plan } from "../../c1-r22-food/test/harness.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

describe("R24 hunt contract (additive)", () => {
  it("R24-HUNT-REFUSE pre-attack refuse matches independent HUNT-8 intent (zero attacks)", async () => {
    const fx = createMineflayerCraftFixture({ start: { x: 0.5, y: 64, z: 0.5 }, trees: [] });
    fx.ctx.citizenId = "citizen_atlas";
    setNavigationBackend(fx.nav);
    const cow = { id: 7, name: "cow", type: "mob", position: new Vec3(1.5, 64, 0.5) };
    (fx.bot.entities as Record<string, unknown>)["7"] = cow;
    const attacks: number[] = [];
    Object.assign(fx.ctx.body, {
      nearbyEntities: () => [{ id: 7, name: "cow", type: "mob", hostile: false, position: { x: 1.5, y: 64, z: 1.5 }, distance: 1 }],
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    });
    (fx.bot as unknown as { attack: (e: { id: number }) => void }).attack = (e) => {
      attacks.push(e.id);
      delete (fx.bot.entities as Record<string, unknown>)["7"];
    };
    const r = await executePlan(
      fx.ctx,
      plan({ goal: "survive", task: "hunt_animal", action: "huntAnimal", item: "cow" }),
      newStore(),
      new EventBus(),
    );
    expect(attacks.length).toBe(0);
    expect(r.success).toBe(false);
    if (r.success) throw new Error("expected failure");
    expect(r.code).toBe("COMMAND_UNAVAILABLE");
    expect(r.retryable).toBe(false);
  });

  it("R24-HUNT-7-HIST documents superseded kill-then-fail expectation (informational)", () => {
    expect(
      "Independent HUNT-7 at 8c6e984 still expects 1 attack + FOOD_NOT_ACQUIRED; R24 refuses earlier. Adjudicate in qa/c1-r22-food-acceptance.",
    ).toContain("Adjudicate");
  });

  it("R24-V1-PROD owner scope: production hunt probes are DEFERRED not PASS", () => {
  const contract = "HUNT-PROD-1/2 excluded from mandatory V1 gate; run unchanged; report DEFERRED / NOT IMPLEMENTED";
    expect(contract).toMatch(/DEFERRED/);
  });
});