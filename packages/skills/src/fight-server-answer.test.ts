/** Whether a mob died or only went out of sight, as the server tells it: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attackHostile, huntAnimal } from "./combat.js";
import { createPaperServer, standStill, walkAgain } from "./testing/paper-server.js";

const MOB = 77;
const COW = 30;
const ZOMBIE = 150;
let server: Awaited<ReturnType<typeof createPaperServer>>;

/** The server spawns a mob within reach, and 700 ms later removes it: killed, or merely gone. */
async function start(type: number, end: "dies" | "vanishes") {
  server = await createPaperServer({});
  Object.assign(server.ctx.body, { trackEntity() {}, clearTrackedEntity() {} });
  const { x, y, z } = server.bot.entity.position;
  server.client.emit("spawn_entity", {
    entityId: MOB,
    objectUUID: "00000000-0000-0000-0000-000000000077",
    type,
    x: x + 2,
    y,
    z,
    pitch: 0,
    yaw: 0,
    headPitch: 0,
    objectData: 0,
    velocity: { x: 0, y: 0, z: 0 },
  });
  setTimeout(() => {
    if (end === "dies") server.client.emit("entity_status", { entityId: MOB, entityStatus: 3 });
    server.client.emit("entity_destroy", { entityIds: [MOB] });
  }, 700);
}

beforeEach(standStill);
afterEach(async () => {
  await server.stop();
  walkAgain();
});

describe("fighting", () => {
  it("reports a mob the server says has died as killed", async () => {
    await start(ZOMBIE, "dies");
    const result = await attackHostile(server.ctx, ["zombie"], { collect: false });
    expect(result).toMatchObject({ success: true, data: { killed: true } });
  });

  it("does not claim a mob that vanished", async () => {
    await start(ZOMBIE, "vanishes");
    const result = await attackHostile(server.ctx, ["zombie"], { collect: false });
    expect(result).toMatchObject({ success: false, code: "ENTITY_REMOVED" });
  });
});

describe("hunting", () => {
  it("succeeds when the server says the animal has died", async () => {
    await start(COW, "dies");
    expect(await huntAnimal(server.ctx, MOB)).toMatchObject({ success: true });
  });

  it("does not claim an animal that vanished", async () => {
    await start(COW, "vanishes");
    expect(await huntAnimal(server.ctx, MOB)).toMatchObject({
      success: false,
      code: "ENTITY_REMOVED",
    });
  });
});
