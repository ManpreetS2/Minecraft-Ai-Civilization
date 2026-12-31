/**
 * The stations "stone" and "wood" with Mineflayer's own bot and the production dig against a model of the server, which
 * can also send the breaker the break effect. That a real Paper server does not is what the station is there to show.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventBus, type Vec3 } from "@civ/shared";
import { createPaperServer, standStill, walkAgain } from "@civ/skills/testing/paper-server";
import { executePlan } from "../executor.js";
import type { PlannedTask } from "../planner.js";
import { CivilizationStore } from "../store.js";
import type { StationTools } from "./body-course.js";
import { listenForBreakEffect } from "./body-course-run.js";
import { STATIONS } from "./body-course-stations.js";

let server: Awaited<ReturnType<typeof createPaperServer>>;
let store: CivilizationStore;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  standStill();
  store = new CivilizationStore(":memory:");
  server = await createPaperServer({ latencyMs: 20 });
});
afterEach(async () => {
  await server.stop();
  store.close();
  walkAgain();
  vi.restoreAllMocks();
});

type Digs = {
  /** The item each broken block leaves in the pack. Undefined: nothing is picked up. */
  drop?: string;
  /** The server sends the break effect to the breaker this long after the block change. */
  effectAfterMs?: number;
  /** What the server says to `list`. */
  players?: number;
  /** Runs when the server is told of the start of a dig. */
  onDig?(at: Vec3, nth: number): void;
};

const breakEffect = (location: Vec3) => ({ effectId: 2001, location, data: 1, global: false });

/** Run a station's own build and run. The model has one chunk, so the station lies in it and the rest is left out. */
async function run(name: string, { drop, onDig, effectAfterMs, players = 1 }: Digs) {
  const station = STATIONS.find((s) => s.name === name)!;
  const origin = { x: 0, y: 64, z: 7 };
  const at = (x: number, y: number, z: number) => ({
    x: origin.x + x,
    y: origin.y + y,
    z: origin.z + z,
  });
  const inside = ({ x, y, z }: Vec3) => x >= 0 && x < 16 && z >= 0 && z < 16 && y >= 62;
  const digging = new Set<string>();
  let digs = 0;
  let seen = 0;
  const key = ({ x, y, z }: Vec3) => `${x},${y},${z}`;
  const watch = setInterval(() => {
    for (const { name: packet, packet: data } of server.sent.slice(seen)) {
      if (packet !== "block_dig" || data.status !== 0) continue;
      digging.add(key(data.location));
      onDig?.(data.location, ++digs);
    }
    seen = server.sent.length;
    for (const cell of digging) {
      const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
      if (server.block({ x, y, z }) !== "air") continue;
      digging.delete(cell);
      if (effectAfterMs !== undefined)
        setTimeout(
          () => server.client.emit("world_event", breakEffect({ x, y, z })),
          effectAfterMs,
        );
      if (drop) server.pickUp({ name: drop, count: 1 });
    }
  }, 5);
  const tools = {
    at,
    async fill(from: [number, number, number], to: [number, number, number], block: string) {
      for (let x = from[0]; x <= to[0]; x++)
        for (let y = from[1]; y <= to[1]; y++)
          for (let z = from[2]; z <= to[2]; z++)
            if (inside(at(x, y, z))) server.setBlock(at(x, y, z), block.replace(/\[.*/, ""));
      await server.settle(50);
    },
    async give(item: string, count: number) {
      server.give(36, { name: item, count });
      await server.settle(50);
    },
    choose: (goal: string) =>
      executePlan(
        server.ctx,
        { goal, task: goal, action: "mineBlock" } as PlannedTask,
        store,
        new EventBus(),
      ),
    onBreakEffect: (tell: (cell: Vec3) => void) => listenForBreakEffect(server.bot, tell),
    command: async (line: string, confirmed: RegExp) =>
      line === "list"
        ? `There are ${players} of a max of 2 players online: Tester`.match(confirmed)
        : null,
    serverCount: async (item: string) => server.held()[item] ?? 0,
    serverBlockIs: async (cell: Vec3, block: string) => server.block(cell) === block,
    wait: (ms: number) => server.settle(ms),
    over: () => false,
  } as unknown as StationTools;
  try {
    // Nothing but the station itself may be found in the model.
    for (let x = 0; x < 16; x++)
      for (let z = 0; z < 16; z++) server.setBlock({ x, y: 63, z }, "grass_block");
    await station.build!(tools);
    // The body of the model does not walk, so a hill is built around it. Without a step up it would first dig itself out.
    const { x, y, z } = server.bot.entity.position.floored();
    for (const up of [1, 2]) server.setBlock({ x: x - 1, y: y + up, z }, "air");
    await server.settle(50);
    return await station.run(tools).then(
      (reason) => `passed: ${reason}`,
      (error: Error) => `failed: ${error.message}`,
    );
  } finally {
    clearInterval(watch);
  }
}

it("passes three own stones when the breaker gets no break effect", async () => {
  expect(await run("stone", { drop: "cobblestone" })).toBe(
    "passed: event 2001 came for 0 of 3 stones gone; 3 reported as his own; server counts 3 cobblestone",
  );
}, 30_000);

it("fails when the server sends the breaker the break effect for his own digs", async () => {
  server.rules.tellBreaker = true;
  // He digs again and again: the first stone was his own, and so was the second.
  expect(await run("stone", { drop: "cobblestone" })).toBe(
    "failed: event 2001 came for 2 of 2 stones gone; 0 reported as his own; server counts 2 cobblestone; TARGET_GONE: Someone or something else broke the stone first",
  );
}, 30_000);

// The dig itself no longer sees these: it calls all three his own.
it.each([
  ["just after", 60],
  ["well after", 1_500],
])(
  "fails when the break effect for his own digs comes %s the block change",
  async (_when, effectAfterMs) => {
    expect(await run("stone", { drop: "cobblestone", effectAfterMs })).toBe(
      "failed: event 2001 came for 3 of 3 stones gone; 3 reported as his own; server counts 3 cobblestone; the breaker must not get that event",
    );
  },
  30_000,
);

it("does not count the break effect of a stone that he did not mine", async () => {
  const onDig = () => server.client.emit("world_event", breakEffect({ x: 4, y: 64, z: 3 }));
  expect(await run("stone", { drop: "cobblestone", onDig })).toMatch(
    /^passed: event 2001 came for 0 of 3 stones gone/,
  );
}, 30_000);

it("fails when it cannot be told who broke a stone", async () => {
  const onDig = (at: Vec3, nth: number) => {
    if (nth === 2) setTimeout(() => server.setBlock(at, "air"), 50);
  };
  expect(await run("stone", { drop: "cobblestone", onDig })).toMatch(
    /^failed: event 2001 came for 0 of 2 stones gone; 1 reported as his own; .* does not know who broke it \(unknown\)$/,
  );
}, 30_000);

it("fails when a fourth stone is gone, and when a cobblestone is missing", async () => {
  const onDig = (_at: Vec3, nth: number) => {
    // The stone farthest from him, which he does not get to.
    if (nth === 3) server.setBlock({ x: 4, y: 64, z: 3 }, "air");
  };
  expect(await run("stone", { drop: "cobblestone", onDig })).toMatch(
    /^failed: event 2001 came for 0 of 4 stones gone; 3 reported as his own; server counts 3 cobblestone, and both should be 3$/,
  );
}, 30_000);

it("fails when the server counts no cobblestone", async () => {
  expect(await run("stone", {})).toMatch(
    /^failed: .* of 3 stones gone; 3 reported as his own; server counts 0 cobblestone, and both should be 3$/,
  );
}, 30_000);

it("passes at wood when the breaker gets no break effect", async () => {
  expect(await run("wood", { drop: "oak_log" })).toMatch(
    /^passed: 2 logs after \d tries; event 2001 came for 0 logs$/,
  );
}, 60_000);

it.each([
  ["before", undefined],
  ["just after", 60],
  ["well after", 1_500],
])(
  "fails at wood when the break effect for his own logs comes %s the block change",
  async (_when, effectAfterMs) => {
    server.rules.tellBreaker = effectAfterMs === undefined;
    expect(await run("wood", { drop: "oak_log", effectAfterMs })).toMatch(
      /^failed: 2 logs after \d tries; event 2001 came for 2 logs, and only he can have broken them$/,
    );
  },
  60_000,
);

it("only mentions the break effect at wood when somebody else is there who can have broken the logs", async () => {
  expect(await run("wood", { drop: "oak_log", effectAfterMs: 60, players: 2 })).toMatch(
    /^passed: 2 logs after \d tries; event 2001 came for 2 logs$/,
  );
}, 60_000);
