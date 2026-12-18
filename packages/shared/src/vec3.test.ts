import { describe, expect, it } from "vitest";
import { formatVec3, horizontalDistance, vec3 } from "./vec3.js";

describe("horizontalDistance", () => {
  it("ignores the y axis", () => {
    expect(horizontalDistance(vec3(0, 0, 0), vec3(3, 100, 4))).toBe(5);
  });

  it("is symmetric", () => {
    const a = vec3(1, 2, 3);
    const b = vec3(-4, 50, 15);
    expect(horizontalDistance(a, b)).toBe(horizontalDistance(b, a));
  });

  it("is zero for points that differ only in y", () => {
    expect(horizontalDistance(vec3(2, 0, 2), vec3(2, 64, 2))).toBe(0);
  });
});

describe("formatVec3", () => {
  it("formats with one digit by default", () => {
    expect(formatVec3(vec3(1, 2.25, -3.14159))).toBe("1.0, 2.3, -3.1");
  });

  it("respects a custom digits argument", () => {
    expect(formatVec3(vec3(1, 2.5, -3.14159), 3)).toBe("1.000, 2.500, -3.142");
    expect(formatVec3(vec3(1.6, 2.4, 3.5), 0)).toBe("2, 2, 4");
  });
});
