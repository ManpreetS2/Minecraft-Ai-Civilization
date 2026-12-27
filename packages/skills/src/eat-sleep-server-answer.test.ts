/** Eating, sleeping and taking things off, judged by the server's answers: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eatFood } from "./inventory.js";
import { unequip } from "./inventory-service.js";
import { createPaperServer, standStill, walkAgain } from "./testing/paper-server.js";
import { sleep } from "./world.js";

let server: Awaited<ReturnType<typeof createPaperServer>>;
beforeEach(standStill);
afterEach(async () => {
  await server.stop();
  walkAgain();
});

describe("eating", () => {
  const start = async (slot = 36) => {
    server = await createPaperServer({ inventory: { [slot]: { name: "bread", count: 2 } } });
  };
  const eaten = { success: true, data: { item: "bread", food: 15, consumed: true } };

  it.each([
    ["the bar", 37],
    ["the main inventory", 10],
  ])("reports bread from %s as eaten", async (_where, slot) => {
    await start(slot);
    expect(await eatFood(server.ctx)).toMatchObject(eaten);
  });

  it("goes on eating when something is picked up meanwhile", async () => {
    await start();
    setTimeout(() => server.give(20, { name: "dirt", count: 1 }), 500);
    expect(await eatFood(server.ctx)).toMatchObject(eaten);
    expect(server.held()).toEqual({ bread: 1, dirt: 1 });
  });

  it("waits for a slow server", async () => {
    await start();
    server.rules.eatMs = 3_200;
    expect(await eatFood(server.ctx)).toMatchObject(eaten);
  }, 15_000);

  it("fails with the reason when the server does not count it", async () => {
    await start();
    server.rules.refuseEat = true;
    expect(await eatFood(server.ctx)).toMatchObject({
      success: false,
      code: "VERIFY_FAILED",
      error: "The server did not count the bread as eaten",
    });
  }, 15_000);
});

describe("sleeping", () => {
  const at = { x: 9, y: 64, z: 8 };
  let abort: AbortController;
  const start = async () => {
    const half = { facing: "north", occupied: false };
    server = await createPaperServer({
      timeOfDay: 14_000,
      blocks: [
        { at, name: "white_bed", properties: { ...half, part: "foot" } },
        { at: { ...at, z: 7 }, name: "white_bed", properties: { ...half, part: "head" } },
      ],
    });
    abort = new AbortController();
    server.ctx.signal = abort.signal;
  };

  it("sleeps when the server takes longer than Mineflayer waits", async () => {
    await start();
    server.rules.sleepDelayMs = 3_400;
    expect(await sleep(server.ctx, at)).toMatchObject({ success: true, data: { rested: true } });
    expect(server.asleep()).toBe(false);
  }, 20_000);

  it("does not stay in bed after a sleep that was given up", async () => {
    await start();
    server.rules.sleepDelayMs = 4_000;
    setTimeout(() => abort.abort(), 1_000);
    expect(await sleep(server.ctx, at)).toMatchObject({ success: false });
    await server.settle(1_500);
    expect(server.asleep()).toBe(false);
  }, 20_000);

  it("hears that the bed is occupied when another lay down in it first", async () => {
    await start();
    server.rules.latencyMs = 40;
    // The other lies down after this citizen's click was sent and before it reaches the server.
    const watch = setInterval(() => {
      if (!server.sent.some(({ name }) => name === "block_place")) return;
      clearInterval(watch);
      const taken = { facing: "north", occupied: true };
      server.setBlock(at, "white_bed", { ...taken, part: "foot" });
      server.setBlock({ ...at, z: 7 }, "white_bed", { ...taken, part: "head" });
    }, 1);
    const result = await sleep(server.ctx, at);
    expect(result).toMatchObject({
      success: false,
      code: "BED_OCCUPIED",
      error: "the bed is occupied",
    });
  }, 20_000);

  it("does not call the bed occupied when the server does not show that", async () => {
    await start();
    server.rules.refuseSleep = true;
    expect(await sleep(server.ctx, at)).toMatchObject({
      success: false,
      code: "INTERACTION_FAILED",
    });
  }, 20_000);

  it("is out of bed when it says so", async () => {
    await start();
    server.rules.wakeDelayMs = 1_000;
    setTimeout(() => abort.abort(), 500);
    expect(await sleep(server.ctx, at)).toMatchObject({ success: false, code: "CANCELLED" });
    expect(server.asleep()).toBe(false);
  }, 20_000);
});

describe("putting equipment away with no free slot", () => {
  const dirt = Object.fromEntries(
    Array.from({ length: 36 }, (_, i) => [i + 9, { name: "dirt", count: 64 }]),
  );
  it.each([
    ["hand", 36, "iron_sword"],
    ["head", 5, "iron_helmet"],
  ] as const)("keeps it on instead of throwing it away: %s", async (where, slot, item) => {
    server = await createPaperServer({ inventory: { ...dirt, [slot]: { name: item, count: 1 } } });
    const result = await unequip(server.ctx, where);
    await server.settle();
    expect(server.thrown).toEqual([]);
    expect(result).toMatchObject({ success: false, code: "INVENTORY_FULL" });
  });
});
