/** Where a thrown item comes down, by the game's own numbers for one. */
import { expect, it } from "vitest";
import { throwAim } from "./chosen-actions.js";

/** From 0.3 below the eyes, at 0.3 along the look and 0.1 up; then gravity 0.04, drag 0.98 and friction on the ground. */
function restsAt(look: { x: number; y: number }): number {
  const length = Math.hypot(look.x, look.y - 1.62);
  let [x, y] = [0, 1.32];
  let vx = (0.3 * look.x) / length;
  let vy = (0.3 * (look.y - 1.62)) / length + 0.1;
  for (let tick = 0; tick < 100; tick += 1) {
    vy -= 0.04;
    x += vx;
    y = Math.max(0, y + vy);
    const down = y === 0;
    vx *= down ? 0.98 * 0.6 : 0.98;
    vy = down ? 0 : vy * 0.98;
  }
  return x;
}

it.each([0.8, 1, 1.5, 2, 3, 3.5])(
  "lands within reach of a citizen %d blocks away and out of the thrower's",
  (distance) => {
    const lands = restsAt(throwAim({ x: 0, y: 0, z: 0 }, { x: distance, y: 0, z: 0 }));
    // A body picks up what touches it with one block added to each side.
    expect(Math.abs(lands - distance)).toBeLessThan(1.3);
    expect(lands).toBeGreaterThan(1.43);
  },
);

it("flew past anyone near when it was thrown at eye level", () => {
  expect(restsAt({ x: 1, y: 1.6 })).toBeGreaterThan(1 + 1.43);
});
