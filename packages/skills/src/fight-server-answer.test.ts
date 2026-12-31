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
  spawn(MOB, type);
  setTimeout(() => {
    if (end === "dies") die(MOB);
    remove(MOB);
  }, 700);
}
const die = (entityId: number) =>
  server.client.emit("entity_status", { entityId, entityStatus: 3 });
const remove = (...entityIds: number[]) => server.client.emit("entity_destroy", { entityIds });
function spawn(entityId: number, type: number, below = 0) {
  const { x, y, z } = server.bot.entity.position;
  server.client.emit("spawn_entity", {
    entityId,
    objectUUID: `00000000-0000-0000-0000-0000000000${entityId}`,
    type,
    x: x + (below ? 0 : 2),
    y: y - below,
    z,
    pitch: 0,
    yaw: 0,
    headPitch: 0,
    objectData: 0,
    velocity: { x: 0, y: 0, z: 0 },
  });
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

  it("counts the second of two mobs that one sweep killed, while its body still lies there", async () => {
    await start(ZOMBIE, "dies");
    const second = MOB + 1;
    spawn(second, ZOMBIE);
    setTimeout(() => die(second), 700);
    const fight = (entityId: number) =>
      attackHostile(server.ctx, ["zombie"], { collect: false, entityId });
    expect(await fight(MOB)).toMatchObject({ success: true });
    setTimeout(() => remove(second), 300);
    expect(await fight(second)).toMatchObject({ success: true, data: { killed: true } });
  });

  it("does not take a new mob with the number of a dead one for dead", async () => {
    await start(ZOMBIE, "dies");
    expect(await attackHostile(server.ctx, ["zombie"], { collect: false })).toMatchObject({
      success: true,
    });
    spawn(MOB, ZOMBIE);
    setTimeout(() => remove(MOB), 700);
    expect(await attackHostile(server.ctx, ["zombie"], { collect: false })).toMatchObject({
      success: false,
      code: "ENTITY_REMOVED",
    });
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

  it("does not swing from above at an animal too far down to be hit", async () => {
    server = await createPaperServer({});
    Object.assign(server.ctx.body, { trackEntity() {}, clearTrackedEntity() {} });
    spawn(MOB, COW, 2.9);
    let swings = 0;
    server.bot.attack = () => void (swings += 1);
    const result = await huntAnimal({ ...server.ctx, timeoutMs: 2_000 }, MOB);
    expect(result.success).toBe(false);
    expect(swings).toBe(0);
  });
});
