import { expect, it } from "vitest";
import { spareItems } from "./inventory.js";

const spare = (held: Record<string, number>) =>
  Object.fromEntries(spareItems(Object.entries(held).map(([name, count]) => ({ name, count }))));

it("keeps tools and some food back when everything is put away", () => {
  expect(
    spare({ stone_pickaxe: 1, white_bed: 1, oak_log: 20, porkchop: 10, apple: 2, cobblestone: 5 }),
  ).toEqual({ oak_log: 20, porkchop: 2, apple: 2, cobblestone: 5 });
  expect(spare({ porkchop: 6, beef: 3 })).toEqual({ beef: 1 });
  expect(spare({ wooden_axe: 1, porkchop: 8 })).toEqual({});
  expect(
    spareItems([
      { name: "bread", count: 7 },
      { name: "bread", count: 7 },
    ]),
  ).toEqual(new Map([["bread", 6]]));
});
