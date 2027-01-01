/** Which tool a citizen makes when it names none. */
import { expect, it } from "vitest";
import type { SkillContext } from "@civ/skills";
import { bestCraftTarget } from "./tools.js";

const next = (...held: string[]) =>
  bestCraftTarget({
    bot: {
      inventory: {
        items: () => held.map((name) => ({ name, count: name === "cobblestone" ? 3 : 1 })),
      },
    },
  } as unknown as SkillContext);

it("goes from a pickaxe to an axe and a sword, and from wood to stone", () => {
  const wooden = ["wooden_pickaxe", "wooden_axe", "wooden_sword"];
  expect(next()).toBe("wooden_pickaxe");
  expect(next("cobblestone")).toBe("stone_pickaxe");
  expect(next("wooden_pickaxe")).toBe("wooden_axe");
  expect(next("wooden_pickaxe", "cobblestone")).toBe("stone_axe");
  expect(next("wooden_pickaxe", "wooden_axe")).toBe("wooden_sword");
  expect(next(...wooden)).toBeUndefined();
  expect(next(...wooden, "cobblestone")).toBe("stone_pickaxe");
  expect(next(...wooden, "stone_pickaxe", "cobblestone")).toBe("stone_axe");
  expect(next("iron_pickaxe", "stone_axe", "stone_sword", "cobblestone")).toBeUndefined();
});
