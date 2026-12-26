/** What a server receives while a body moves: a real Mineflayer client, connected to a stand-in server on this computer. */
import { createRequire } from "node:module";
import mineflayer from "mineflayer";
import { afterEach, expect, it, vi } from "vitest";
import { installModernMovement } from "./movement-sync.js";

const VERSION = "1.21.11";
const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const protocol = require("minecraft-protocol");
const registry = require("prismarine-registry")(VERSION);
const Chunk = require("prismarine-chunk")(registry);
const { Vec3 } = require("vec3");

type Packet = { name: string; keys: string[] };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

/** One loaded chunk with a stone floor, and the body on it. */
function welcome(client: { write(name: string, data: unknown): void }) {
  client.write("login", { ...registry.loginPacket, entityId: 1 });
  const chunk = new Chunk({ minY: -64, worldHeight: 384 });
  for (let x = 0; x < 16; x += 1)
    for (let z = 0; z < 16; z += 1)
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
  const at = { x: 8, y: 61, z: 3, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0 };
  client.write("position", { teleportId: 1, ...at, flags: {} });
}

it("ends each tick once and reports every held key", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const received: Packet[] = [];
  const server = protocol.createServer({
    version: VERSION,
    "online-mode": false,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("playerJoin", (client: never) => {
    (client as { on(event: string, told: (data: never, meta: never) => void): void }).on(
      "packet",
      (data: { inputs?: Record<string, boolean> }, meta: { name: string }) => {
        const keys = Object.entries(data.inputs ?? {}).filter(([, down]) => down === true);
        received.push({ name: meta.name, keys: keys.map(([key]) => key) });
      },
    );
    welcome(client);
  });
  const bot = mineflayer.createBot({
    username: "Atlas",
    host: "127.0.0.1",
    port: server.socketServer.address().port,
    version: VERSION,
    auth: "offline",
  });
  cleanups.push(() => bot.end());
  installModernMovement(bot);
  await new Promise<void>((resolve) => bot.once("spawn", () => resolve()));
  await bot.waitForTicks(20);

  let ticks = 0;
  bot.on("physicsTick", () => void (ticks += 1));
  const startZ = bot.entity.position.z;
  received.length = 0;
  bot.setControlState("forward", true);
  bot.setControlState("jump", true);
  await bot.waitForTicks(8);
  bot.setControlState("sneak", true);
  await bot.waitForTicks(8);
  const walked = Math.abs(bot.entity.position.z - startZ);
  await vi.waitFor(() =>
    expect(received.filter((p) => p.name === "position").length).toBeGreaterThanOrEqual(ticks - 1),
  );
  // Packets of the idle ticks before may still arrive after the list was emptied.
  const pressed = received.findIndex((p) => p.keys.length > 0);
  expect(pressed, "the server was never told of a pressed key").toBeGreaterThanOrEqual(0);
  const seen = received.slice(pressed);

  expect(walked).toBeGreaterThan(1);
  // One movement, then one end, never two ends in a row.
  const order = seen.map((p) => p.name).filter((name) => name !== "player_input");
  expect(order.filter((name, i) => name === "tick_end" && order[i + 1] === "tick_end")).toEqual([]);
  // The server is told of the keys within each tick, and a sneak does not clear the others.
  // (The first packets may still be from the ticks before the keys were pressed.)
  const every = seen.filter((p) => p.name === "player_input").map((p) => p.keys);
  const inputs = every.slice(every.findIndex((keys) => keys.length > 0));
  expect(inputs.length).toBeGreaterThanOrEqual(ticks - 2);
  expect(inputs.filter((keys) => !keys.includes("forward") || !keys.includes("jump"))).toEqual([]);
  expect(inputs.at(-1)).toContain("shift");
}, 30_000);
