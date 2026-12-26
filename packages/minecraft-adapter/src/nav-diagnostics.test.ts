import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PATH_LOGS_PER_RUN,
  MAX_TERRAIN_DUMPS_PER_RUN,
  logChosenPath,
  logStuckTerrain,
  resetNavDiagnostics,
} from "./nav-diagnostics.js";

function fakeBot(): Bot {
  return {
    entity: { position: { x: 10.5, y: 70, z: 20.5 } },
    blockAt: (p: { x: number; y: number; z: number }) => ({
      name: p.y < 69 ? "stone" : p.y === 69 ? "grass_block" : "air",
    }),
  } as unknown as Bot;
}

/** A bot whose blockAt is Mineflayer's: the block lookup of a loaded prismarine world. */
function botInRealWorld(): Bot {
  const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
  const registry = require("prismarine-registry")("1.21.11");
  const Chunk = require("prismarine-chunk")(registry);
  const world = new (require("prismarine-world")(registry))(null).sync;
  world.setColumn(0, 0, new Chunk({ minY: -64, worldHeight: 384 }));
  world.setBlockStateId(new Vec3(10, 69, 10), registry.blocksByName.grass_block.defaultState);
  return {
    entity: { position: new Vec3(10.5, 70, 10.5) },
    blockAt: (at: Vec3) => world.getBlock(at),
  } as unknown as Bot;
}

describe("nav diagnostics (#120)", () => {
  beforeEach(resetNavDiagnostics);

  it("dumps a compact terrain column with goal height difference on failure codes", () => {
    const lines: string[] = [];
    const logged = logStuckTerrain(fakeBot(), "STUCK", { x: 30, y: 80, z: 20 }, (l) =>
      lines.push(l),
    );
    expect(logged).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("STUCK");
    expect(lines[0]).toContain("goal=30,80,20");
    expect(lines[0]).toContain("dy_to_goal=10.0");
    expect(lines[0]).toContain("y-6:");
    expect(lines[0]).toContain("y+3:");
    expect(lines[0]).toContain("stone");
  });

  it("prints the terrain with Mineflayer's own block lookup (#115)", () => {
    const lines: string[] = [];
    expect(
      logStuckTerrain(botInRealWorld(), "HAZARD_BLOCKED", { x: 12, y: 65, z: 10 }, (l) =>
        lines.push(l),
      ),
    ).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("y-1:...../...../..a../...../.....");
    expect(lines[0]).toContain("key[a=grass_block]");
  });

  it("spends one line on a place where several tries of a trip fail the same way", () => {
    const lines: string[] = [];
    const bot = fakeBot();
    const failAt = (x: number, code: string) => {
      bot.entity.position.x = x;
      logStuckTerrain(bot, code, { x: 30, y: 80, z: 20 }, (l) => lines.push(l));
    };
    for (let i = 0; i < 5; i += 1) failAt(10.5, "STUCK");
    expect(lines).toHaveLength(1);
    failAt(10.5, "HAZARD_BLOCKED");
    failAt(11.5, "STUCK");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("[diag terrain 3/10]");
  });

  it("ignores other codes and caps dumps per run", () => {
    const lines: string[] = [];
    const bot = fakeBot();
    expect(logStuckTerrain(bot, "CANCELLED", { x: 0, y: 0, z: 0 }, (l) => lines.push(l))).toBe(
      false,
    );
    for (let i = 0; i < MAX_TERRAIN_DUMPS_PER_RUN + 5; i += 1) {
      bot.entity.position.x = i;
      logStuckTerrain(bot, "PATH_FAILED", { x: 0, y: 0, z: 0 }, (l) => lines.push(l));
    }
    expect(lines).toHaveLength(MAX_TERRAIN_DUMPS_PER_RUN);
  });

  it("logs first/last cell, max rise and max drop for far paths only", () => {
    const lines: string[] = [];
    const far = Array.from({ length: 20 }, (_, i) => ({
      x: i,
      y: 64 + (i === 5 ? 3 : i > 5 ? 3 : 0) - (i === 12 ? 2 : 0),
      z: 0,
    }));
    expect(logChosenPath(far.slice(0, 5), { x: 1, y: 1, z: 1 }, (l) => lines.push(l))).toBe(false);
    expect(logChosenPath(far, { x: 19, y: 67, z: 0 }, (l) => lines.push(l))).toBe(true);
    expect(lines[0]).toContain("first=0,64,0");
    expect(lines[0]).toContain("last=19,67,0");
    expect(lines[0]).toContain("max_rise=3");
    expect(lines[0]).toContain("max_drop=2");
    for (let i = 0; i < MAX_PATH_LOGS_PER_RUN + 3; i += 1) {
      logChosenPath(far, { x: 19, y: 67, z: 0 }, (l) => lines.push(l));
    }
    expect(lines).toHaveLength(MAX_PATH_LOGS_PER_RUN);
  });
});
