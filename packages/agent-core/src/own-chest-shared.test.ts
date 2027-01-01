/** Taking out of the own chest while another uses it: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPaperServer, standStill, walkAgain } from "@civ/skills/testing/paper-server";
import { EventBus } from "@civ/shared";
import { communityPhysicalState } from "./community-physical-state.js";
import { executePlan } from "./executor.js";
import { takeFromOwnChest } from "./own-chest.js";
import { ownPlaces } from "./own-places.js";
import { CivilizationStore } from "./store.js";

const at = { x: 9, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;
let store: CivilizationStore;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  standStill();
  server = await createPaperServer({ blocks: [{ at, name: "chest" }] });
  store = new CivilizationStore(":memory:");
  store.enablePrivateOwnership();
  communityPhysicalState(store).forCitizen("citizen_atlas").registerAsset("chest", "overworld", at);
  server.ctx.citizenId = "citizen_atlas";
});
afterEach(async () => {
  await server.stop();
  store.close();
  walkAgain();
  vi.restoreAllMocks();
});

it("takes 8 and no more while 4 of the same are put in", async () => {
  server.fill(at, { 0: { name: "oak_log", count: 10 } });
  let added = false;
  server.rules.beforeClick = (click) => {
    if (click !== 2 || added) return;
    added = true;
    server.fill(at, { 5: { name: "oak_log", count: 4 } });
  };
  const result = await takeFromOwnChest(server.ctx, store, "oak_log", 8, (_chest, take) =>
    take({ ...server.ctx, authorizeContainer: () => true }),
  );
  expect(result).toMatchObject({ success: true, data: { count: 8, collected: 8, whose: "own" } });
  // It remembers all it saw in there, not only what it took.
  expect(ownPlaces(server.ctx, store)[0]?.contents).toEqual({ oak_log: 6 });
  expect([server.held(), server.chest(at)]).toEqual([{ oak_log: 8 }, { oak_log: 6 }]);
}, 15_000);

it("remembers everything in the chest after each use, also when what it wanted was not there", async () => {
  server.fill(at, { 0: { name: "beef", count: 4 }, 1: { name: "stone_pickaxe", count: 1 } });
  const take = (item: string | undefined, count: number) =>
    takeFromOwnChest(server.ctx, store, item, count, (_chest, use) =>
      use({ ...server.ctx, authorizeContainer: () => true }),
    );
  const remembered = () => ownPlaces(server.ctx, store)[0]?.contents;
  expect(remembered()).toBeUndefined();
  expect(await take("oak_log", 1)).toMatchObject({ success: false, code: "ITEM_NOT_FOUND" });
  expect(remembered()).toEqual({ beef: 4, stone_pickaxe: 1 });
  expect(await take("beef", 2)).toMatchObject({ success: true, data: { count: 2 } });
  expect(remembered()).toEqual({ beef: 2, stone_pickaxe: 1 });
  // Naming nothing, or just "food", takes the food it remembers.
  expect(await take(undefined, 1)).toMatchObject({ success: true, data: { item: "beef" } });
  expect(await take("food", 1)).toMatchObject({ success: true, data: { item: "beef" } });
  expect(await take(undefined, 1)).toMatchObject({ success: false, code: "INVALID_ARGUMENT" });
  const put = await executePlan(
    server.ctx,
    {
      action: "depositItems",
      task: "deposit",
      goal: "deposit",
      source: "llm",
      reason: "test",
      priority: 1,
      item: "beef",
      count: 1,
    },
    store,
    new EventBus(),
  );
  expect(put).toMatchObject({ success: true });
  expect(remembered()).toEqual({ stone_pickaxe: 1, beef: 1 });
}, 30_000);
