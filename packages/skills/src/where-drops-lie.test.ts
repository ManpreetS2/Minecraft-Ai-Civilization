import { expect, it } from "vitest";
import type { SkillContext } from "./context.js";
import { whereDropsLie } from "./collect.js";

const at = (x: number, y: number, z: number) => ({ x, y, z });
const ctx = (entities: object) =>
  ({
    bot: {
      entity: { position: at(0.5, 64, 0.5) },
      entities,
      blockAt: ({ y }: { y: number }) => ({ name: y === 67 ? "oak_leaves" : "air" }),
    },
  }) as unknown as SkillContext;

it("says where a drop that was not picked up lies", () => {
  const entities = {
    1: { name: "player", position: at(0.5, 64, 0.5) },
    2: { name: "item", position: at(9.5, 64, 0.5) },
    3: { name: "item", position: at(3.5, 68, 0.5) },
  };
  expect(whereDropsLie(ctx(entities), at(3, 69, 0))).toBe(
    "a drop lies 3 blocks away, 4 above you, in air on oak_leaves",
  );
});

it("says so when there is none", () => {
  expect(whereDropsLie(ctx({}), at(3, 69, 0))).toBe("no drop is in sight");
  const far = { 1: { name: "item", position: at(40, 64, 0) } };
  expect(whereDropsLie(ctx(far), at(3, 69, 0))).toBe("no drop is in sight");
});
