/**
 * First body course on a real server: at every wall, step and bank the body hung. A real Mineflayer client against a
 * stand-in server that puts a body back, without a word, when its box reaches into a block, however little.
 */
import { createRequire } from "node:module";
import mineflayer from "mineflayer";
import { afterEach, expect, it, vi } from "vitest";
import { installModernMovement } from "./movement-sync.js";
import { navigationBackend } from "./navigation.js";
import { installSurfaceReflex } from "./surface-reflex.js";
import type { BlockNameAt } from "./testing/real-physics.js";

const VERSION = "1.21.11";
const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const protocol = require("minecraft-protocol");
const registry = require("prismarine-registry")(VERSION);
const Chunk = require("prismarine-chunk")(registry);
const { Vec3 } = require("vec3");

/** The game keeps a player's size as 32-bit numbers: it is a little wider than 0.6. */
const HALF_WIDTH = Math.fround(0.6) / 2;
const HEIGHT = Math.fround(1.8);
type Point = { x: number; y: number; z: number };
type Client = {
  write(name: string, data: unknown): void;
  on(
    event: "packet",
    told: (data: Point & { teleportId: number }, meta: { name: string }) => void,
  ): void;
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

async function join(nameAt: BlockNameAt, start: Point) {
  const refused: Point[] = [];
  const reachesIn = ({ x, y, z }: Point) => {
    for (let bx = Math.floor(x - 1); bx <= x + 1; bx += 1)
      for (let bz = Math.floor(z - 1); bz <= z + 1; bz += 1)
        for (let by = Math.floor(y); by < y + HEIGHT; by += 1)
          if (
            !["air", "water"].includes(nameAt(bx, by, bz)) &&
            x + HALF_WIDTH > bx &&
            x - HALF_WIDTH < bx + 1 &&
            z + HALF_WIDTH > bz &&
            z - HALF_WIDTH < bz + 1 &&
            by + 1 > y
          )
            return true;
    return false;
  };
  const server = protocol.createServer({
    version: VERSION,
    "online-mode": false,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("playerJoin", (client: Client) => {
    client.write("login", { ...registry.loginPacket, entityId: 1 });
    for (let cx = 6; cx <= 10; cx += 1)
      for (let cz = -2; cz <= 1; cz += 1) {
        const chunk = new Chunk({ minY: -64, worldHeight: 384 });
        for (let x = 0; x < 16; x += 1)
          for (let z = 0; z < 16; z += 1)
            for (let y = 48; y < 72; y += 1) {
              const { defaultState } = registry.blocksByName[nameAt(cx * 16 + x, y, cz * 16 + z)];
              chunk.setBlockStateId(new Vec3(x, y, z), defaultState);
            }
        client.write("map_chunk", {
          x: cx,
          z: cz,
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
      }
    client.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
    let teleportId = 0;
    let awaited = 0;
    let good = start;
    const put = () => {
      awaited = teleportId += 1;
      client.write("position", {
        teleportId,
        ...good,
        dx: 0,
        dy: 0,
        dz: 0,
        yaw: -90,
        pitch: 0,
        flags: {},
      });
    };
    client.on("packet", (data, { name }) => {
      if (name === "teleport_confirm" && data.teleportId === awaited) awaited = 0;
      // As the server does: nothing counts until its teleport is confirmed.
      if (!["position", "position_look"].includes(name) || awaited) return;
      const { x, y, z } = data;
      if (reachesIn({ x, y, z })) {
        refused.push({ x, y, z });
        put();
      } else good = { x, y, z };
    });
    put();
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
  installSurfaceReflex(bot);
  await new Promise<void>((resolve) => bot.once("spawn", () => resolve()));
  await bot.waitForTicks(10);
  return { bot, refused };
}

const ground = (y: number) => (y < 64 ? "stone" : "air");
/** The course's stations, x from 128. */
const STEPS: BlockNameAt = (x, y) =>
  y >= 64 && y < 68 && x >= 132 + y - 64 && x <= 143 - (y - 64) ? "stone" : ground(y);
const TUNNEL: BlockNameAt = (x, y, z) => {
  if (y < 64 || y > 67 || x < 131 || x > 142) return ground(y);
  const inside = (z === 0 && x <= 136) || (x === 136 && z >= 0 && z <= 4) || (z === 4 && x >= 136);
  return y < 66 && inside ? "air" : "stone";
};
const DEEP: BlockNameAt = (x, y, z) =>
  Math.abs(x - 128) <= 5 && Math.abs(z) <= 5 && y >= 55 && y < 64 ? "water" : ground(y);

it.each([
  ["four steps", STEPS, 64, { x: 148, y: 64, z: 0 }],
  ["a bent tunnel", TUNNEL, 64, { x: 146, y: 64, z: 4 }],
  ["deep water with a bank", DEEP, 59, { x: 138, y: 64, z: 0 }],
])(
  "gets past %s, and is never put back by the server",
  async (_name, nameAt, y, goal) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { bot, refused } = await join(nameAt, { x: 128.5, y, z: 0.5 });
    await navigationBackend().navigateToPosition(bot, goal, { range: 1, timeoutMs: 15_000 });
    expect(refused).toEqual([]);
    expect(bot.entity.position.y).toBeCloseTo(64, 1);
    expect(Math.abs(bot.entity.position.x - goal.x)).toBeLessThan(3);
  },
  40_000,
);

it("says so in the log when the server puts the body back", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const { bot } = await join((x, y) => (x === 131 && y > 63 ? "stone" : ground(y)), {
    x: 128.5,
    y: 64,
    z: 0.5,
  });
  bot.physics = Object.assign(bot.physics as object, { playerHalfWidth: 0.3 }) as never;
  await bot.look(-Math.PI / 2, 0, true);
  bot.setControlState("forward", true);
  await bot.waitForTicks(40);
  const lines = log.mock.calls
    .map(([line]) => String(line))
    .filter((l) => l.includes("[diag move]"));
  expect(lines[0]).toMatch(
    /server put the body back from 130\.7000000,64\.0000000,0\.5\d* to 130\.6/,
  );
  expect(lines.length).toBeLessThan(4);
}, 40_000);
