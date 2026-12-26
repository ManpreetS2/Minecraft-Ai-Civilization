/** A dig counts only once the server has answered it: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { collectResource } from "./collect.js";
import { mineBlock } from "./gather.js";
import { mineKnownOre } from "./mine.js";
import { createPaperServer, standStill, walkAgain } from "./testing/paper-server.js";

const at = { x: 7, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  standStill();
  server = await createPaperServer({ latencyMs: 40, blocks: [{ at, name: "dirt" }] });
});
afterEach(async () => {
  await server.stop();
  walkAgain();
  vi.restoreAllMocks();
});

const believed = () => server.bot.blockAt(new Vec3(at.x, at.y, at.z))?.name;

describe("digging and the server's answer", () => {
  it("succeeds once the server broke the block", async () => {
    const result = await mineBlock(server.ctx, ["dirt"], 8);
    expect(result.success).toBe(true);
    expect([server.block(at), believed()]).toEqual(["air", "air"]);
  }, 15_000);

  it.each(["silent", "corrected"] as const)(
    "does not report a block as mined that the server kept (%s refusal)",
    async (refusal) => {
      server.rules.refuseDig = refusal;
      const result = await mineBlock(server.ctx, ["dirt"], 8);
      expect(result).toMatchObject({
        success: false,
        code: "DIG_FAILED",
        error: "The server did not break the dirt",
      });
      expect([server.block(at), believed()]).toEqual(["dirt", "dirt"]);
    },
    30_000,
  );

  it("waits for a server that breaks the block later than the client reckoned", async () => {
    server.rules.digFactor = 2.5;
    const result = await mineBlock(server.ctx, ["dirt"], 8);
    expect(result.success).toBe(true);
    expect([server.block(at), believed()]).toEqual(["air", "air"]);
  }, 15_000);

  it("ends with a reason when the server never answers, and does not keep a hole", async () => {
    const dig = server.client.write as (name: string, packet: object) => void;
    server.client.write = (name: string, packet: object) => {
      if (name !== "block_dig") dig(name, packet);
    };
    await expect(
      server.bot.dig(server.bot.blockAt(new Vec3(at.x, at.y, at.z))!, true),
    ).rejects.toThrow("The server did not answer the dig of the dirt");
    expect(believed()).toBe("dirt");
  }, 15_000);

  it("puts the block back even when the citizen was interrupted meanwhile", async () => {
    server.rules.refuseDig = "silent";
    const abort = new AbortController();
    server.ctx.signal = abort.signal;
    const digging = mineBlock(server.ctx, ["dirt"], 8);
    while (believed() !== "air") await server.settle(5);
    abort.abort();
    expect(await digging).toMatchObject({ success: false, code: "CANCELLED" });
    await server.settle(2_500);
    expect(believed()).toBe("dirt");
  }, 15_000);
});

describe("a second citizen after the same block", () => {
  const log = { x: 10, y: 64, z: 8 };
  const digs = (status: number) =>
    server.sent.filter(({ name, packet }) => name === "block_dig" && packet.status === status);
  /** Runs once the server has been told of the start (0) or, with `after` 0, of the end (2) of a dig. */
  const when = async (status: number, after: number, act: () => void) => {
    while (digs(status).length === 0) await server.settle(1);
    if (after) await server.settle(after);
    act();
  };
  const collect = () =>
    collectResource(server.ctx, ["oak_log"], 1, 8, undefined, { dropWaitMs: 100 });
  const wasFirst = {
    success: false,
    error: "Someone or something else broke the oak_log first, and no drop was collected",
    details: { mined: 0 },
  };

  it("does not count a block the other broke mid-dig, and goes on to the next", async () => {
    const next = { x: 7, y: 64, z: 11 };
    server.setBlock(next, "dirt");
    await server.settle();
    void when(0, 200, () => server.breakByOther(digs(0)[0]!.packet.location));
    const result = await mineBlock(server.ctx, ["dirt"], 8);
    const first = digs(0)[0]!.packet.location as Vec3;
    expect(digs(0)).toHaveLength(2);
    expect(result).toMatchObject({ success: true, data: { name: "dirt" } });
    expect(result.success && result.data.position).not.toMatchObject({ x: first.x, z: first.z });
  }, 15_000);

  it("says who was first at a log, mid-dig", async () => {
    server.setBlock(log, "oak_log");
    await server.settle();
    void when(0, 200, () => server.breakByOther(log));
    expect(await collect()).toMatchObject(wasFirst);
  }, 15_000);

  it("says so too when the other is first by less than the way to the server", async () => {
    server.setBlock(log, "oak_log");
    await server.settle();
    void when(2, 0, () => server.breakByOther(log));
    expect(await collect()).toMatchObject(wasFirst);
  }, 15_000);

  it("says only that the log went when nothing tells who broke it", async () => {
    server.setBlock(log, "oak_log");
    await server.settle();
    void when(0, 200, () => server.setBlock(log, "air"));
    expect(await collect()).toMatchObject({
      success: false,
      error:
        "The oak_log went before the dig was finished; what removed it is not known, and no drop was collected",
    });
  }, 15_000);

  it("still calls its own dig its own when the drop is lost", async () => {
    server.setBlock(log, "oak_log");
    await server.settle();
    expect(await collect()).toMatchObject({
      success: false,
      error: "Broke oak_log but did not collect a drop into inventory",
      details: { mined: 1 },
    });
  }, 15_000);

  it("does not list ore the other broke as mined", async () => {
    server.give(36, { name: "stone_pickaxe", count: 1 });
    server.setBlock(log, "coal_ore");
    await server.settle();
    void when(0, 200, () => server.breakByOther(log));
    const searchOrigin = { x: 8, y: 64, z: 8 };
    expect(
      await mineKnownOre(server.ctx, { resource: "coal", searchOrigin, searchRadius: 8 }),
    ).toMatchObject({
      success: false,
      error: "Someone or something else broke the coal_ore first, and no drop was collected",
      details: { mined: [] },
    });
  }, 15_000);

  it("goes on to the next ore when the other broke the first", async () => {
    server.give(36, { name: "stone_pickaxe", count: 1 });
    server.setBlock(log, "coal_ore");
    server.setBlock({ x: 6, y: 64, z: 10 }, "coal_ore");
    await server.settle();
    void when(0, 200, () => {
      server.breakByOther(digs(0)[0]!.packet.location);
      server.give(37, { name: "coal", count: 1 });
    });
    const searchOrigin = { x: 8, y: 64, z: 8 };
    const result = await mineKnownOre(server.ctx, {
      resource: "coal",
      searchOrigin,
      searchRadius: 8,
      amount: 1,
    });
    expect(digs(0)).toHaveLength(2);
    expect(result.success && result.data.mined).toMatchObject([
      { position: digs(0)[1]!.packet.location },
    ]);
  }, 15_000);
});
