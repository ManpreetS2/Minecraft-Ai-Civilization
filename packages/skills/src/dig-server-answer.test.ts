/** A dig counts only once the server has answered it: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { mineBlock } from "./gather.js";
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
