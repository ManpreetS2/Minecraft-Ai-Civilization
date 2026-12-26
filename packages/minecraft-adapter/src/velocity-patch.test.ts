/** What a blow does to a body: a real Mineflayer client, connected to a stand-in server on this computer. */
import { createRequire } from "node:module";
import mineflayer from "mineflayer";
import { afterEach, describe, expect, it } from "vitest";
import { installHitReflex } from "./hit-reflex.js";
import { patchMineflayerVelocity } from "./velocity-patch.js";

const VERSION = "1.21.11";
const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const protocol = require("minecraft-protocol");
const registry = require("prismarine-registry")(VERSION);
const Chunk = require("prismarine-chunk")(registry);
const { Vec3 } = require("vec3");

type Client = { write(name: string, data: unknown): void };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One loaded chunk with a stone floor as far as z `floor` and nothing beyond, and the body on it. */
function welcome(client: Client, floor: number, z: number) {
  client.write("login", { ...registry.loginPacket, entityId: 1 });
  const chunk = new Chunk({ minY: -64, worldHeight: 384 });
  for (let x = 0; x < 16; x += 1)
    for (let z = 0; z < floor; z += 1)
      chunk.setBlockStateId(new Vec3(x, 60, z), registry.blocksByName.stone.defaultState);
  client.write("map_chunk", {
    x: 0,
    z: 0,
    heightmaps: [],
    chunkData: chunk.dump(),
    blockEntities: [],
    skyLightMask: [],
    blockLightMask: [],
    emptySkyLightMask: [],
    emptyBlockLightMask: [],
    skyLight: [],
    blockLight: [],
  });
  client.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
  const at = { x: 8, y: 61, z, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0 };
  client.write("position", { teleportId: 1, ...at, flags: {} });
}

async function join(floor = 16, z = 3) {
  const server = protocol.createServer({
    version: VERSION,
    "online-mode": false,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const joined = new Promise<Client>((resolve) =>
    server.on("playerJoin", (client: Client) => {
      welcome(client, floor, z);
      resolve(client);
    }),
  );
  const bot = mineflayer.createBot({
    username: "Atlas",
    host: "127.0.0.1",
    port: server.socketServer.address().port,
    version: VERSION,
    auth: "offline",
  });
  cleanups.push(() => bot.end());
  await new Promise<void>((resolve) => bot.once("spawn", () => resolve()));
  patchMineflayerVelocity(bot);
  patchMineflayerVelocity(bot);
  installHitReflex(bot);
  await bot.waitForTicks(20);
  expect(bot.entity.onGround).toBe(true);
  return { bot, client: await joined };
}

describe("a blow moves the body as the server says", () => {
  it("is knocked back by a zombie's hit", async () => {
    const { bot, client } = await join();
    const from = bot.entity.position.clone();
    let highest = from.y;
    bot.on("physicsTick", () => void (highest = Math.max(highest, bot.entity.position.y)));
    // What a hit on a standing player sends: 0.4 blocks per tick away, and 0.36 up.
    client.write("entity_velocity", { entityId: 1, velocity: { x: 0, y: 0.36, z: 0.4 } });
    await bot.waitForTicks(30);
    expect(bot.entity.position.z - from.z).toBeGreaterThan(1.5);
    expect(bot.entity.position.z - from.z).toBeLessThan(3.5);
    expect(highest - from.y).toBeGreaterThan(0.5);
    expect(bot.entity.position.y).toBeCloseTo(61, 3);
  }, 30_000);

  it("is thrown once by an explosion, not twice", async () => {
    const { bot, client } = await join();
    let first: number | undefined;
    const packets = bot._client as unknown as { on(name: string, told: () => void): void };
    packets.on("explosion", () => void (first ??= bot.entity.velocity.z));
    client.write("explosion", {
      center: { x: 8, y: 61, z: 1 },
      radius: 3,
      blockCount: 0,
      playerKnockback: { x: 0, y: 0.3, z: 0.5 },
      explosionParticle: { type: "explosion" },
      sound: { soundId: 1 },
      blockParticles: [],
    });
    await bot.waitForTicks(10);
    expect(first).toBeCloseTo(0.5, 3);
  }, 30_000);

  it("does not go over the edge when it is hit towards it", async () => {
    const { bot, client } = await join(5, 4.5);
    client.write("entity_velocity", { entityId: 1, velocity: { x: 0, y: 0.36, z: 0.4 } });
    await bot.waitForTicks(40);
    expect(bot.entity.position.y).toBeCloseTo(61, 3);
    expect(bot.entity.position.z).toBeLessThan(5.3);
  }, 30_000);
});
