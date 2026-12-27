/** Taking out of the own chest while another uses it: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPaperServer, standStill, walkAgain } from "@civ/skills/testing/paper-server";
import { communityPhysicalState } from "./community-physical-state.js";
import { takeFromOwnChest } from "./own-chest.js";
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
  expect([server.held(), server.chest(at)]).toEqual([{ oak_log: 8 }, { oak_log: 6 }]);
}, 15_000);
