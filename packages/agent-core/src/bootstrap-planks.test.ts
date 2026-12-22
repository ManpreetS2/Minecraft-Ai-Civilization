/** Tool crafting must count every plank type, or it turns all non-oak logs into planks. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { CivilizationStore } from "./store.js";
import { executePlan } from "./executor.js";
import { loadCraftFixture } from "./testing/load-craft-fixture.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

describe("tool crafting plank count", () => {
  it.each(["oak", "acacia", "dark_oak", "mangrove"])(
    "keeps %s logs when 8 planks of that wood are already held",
    async (wood) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const fx = await loadCraftFixture({
        trees: [],
        inventory: [
          { name: `${wood}_planks`, count: 8 },
          { name: `${wood}_log`, count: 3 },
        ],
      });
      setNavigationBackend(fx.nav as NavigationBackend);
      const store = new CivilizationStore(":memory:");
      try {
        await executePlan(
          fx.ctx,
          {
            goal: "bootstrap_tools",
            task: "bootstrap_tools",
            action: "craftItem",
            source: "planner",
            reason: "tools",
            priority: 1,
          },
          store,
          new EventBus(),
        );
      } finally {
        store.close();
      }
      expect(fx.count(`${wood}_log`)).toBe(3);
    },
    30_000,
  );
});
