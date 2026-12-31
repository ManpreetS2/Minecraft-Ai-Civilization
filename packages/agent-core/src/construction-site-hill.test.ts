/** A place to build when the ground around the citizen is higher or lower than where it stands. */
import { BASIC_SHELTER_ID, getBlueprint } from "@civ/minecraft-knowledge";
import { expect, it } from "vitest";
import { selectConstructionSite } from "./construction-site-select.js";
import { SettlementRuntime } from "./settlement-runtime.js";

type Ground = (x: number, z: number) => number;
const select = (ground: Ground, name = "grass_block") =>
  selectConstructionSite({
    blueprint: getBlueprint(BASIC_SHELTER_ID)!,
    from: { x: 0, y: 64, z: 0 },
    citizenId: "citizen_atlas",
    runtime: new SettlementRuntime(),
    getBlock: ({ x, y, z }) =>
      y < ground(x, z) ? name : y === ground(x, z) ? "leaf_litter" : "air",
  });

it.each([
  ["above", 70],
  ["below", 60],
])("finds the terrace %s the slope it stands on", (_, height) => {
  // Every block along z is one higher or lower, until the ground is level again.
  const result = select((_x, z) => {
    const up = Math.sign(height - 64);
    const climbed = Math.max(0, z);
    return z < 0 ? 64 + (z % 4) * 3 : 64 + up * Math.min(climbed, Math.abs(height - 64));
  });
  expect(result).toMatchObject({ ok: true, site: { origin: { y: height } } });
});

it("says so when there is no level ground, and never builds on water", () => {
  const steep = select((x, z) => 64 + ((x * 3 + z * 5) % 7));
  expect(steep).toMatchObject({ ok: false, reason: expect.stringContaining("within 32 blocks") });
  expect(select(() => 64, "water").ok).toBe(false);
});
