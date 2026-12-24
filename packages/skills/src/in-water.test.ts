/** Water plants fill their cell with water, so a citizen must not follow a mob or a drop into them. */
import { describe, expect, it } from "vitest";
import { inWater } from "./gather.js";

const at = (cells: Record<number, string>) =>
  inWater({ x: 0, y: 64, z: 0 }, ({ y }) => ({ name: cells[y] ?? "air" }));

describe("inWater", () => {
  it.each(["water", "kelp", "kelp_plant", "seagrass", "tall_seagrass"])(
    "counts %s at the feet or the head",
    (name) => {
      expect(at({ 64: name })).toBe(true);
      expect(at({ 65: name })).toBe(true);
      expect(at({ 63: name })).toBe(false);
    },
  );

  it.each(["air", "tall_grass", "dried_kelp_block"])("does not count %s", (name) => {
    expect(at({ 64: name, 65: name })).toBe(false);
  });
});
