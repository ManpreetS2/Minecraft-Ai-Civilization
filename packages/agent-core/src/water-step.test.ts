/** A pool whose banks are all too high: one carried block becomes the step out. On Mineflayer's own physics and placing. */
import {
  installSurfaceReflex,
  isStranded,
  isSurfacing,
  navigationBackend,
} from "@civ/minecraft-adapter";
import { realPhysicsBody, type BlockNameAt } from "@civ/minecraft-adapter/testing";
import { EventBus } from "@civ/shared";
import type { SkillContext } from "@civ/skills";
import { Vec3 } from "vec3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cellClaimKey } from "./claims.js";
import { communityPhysicalState } from "./community-physical-state.js";
import { GROUND_CLAIM_KIND } from "./construction-site-select.js";
import { executePlan } from "./executor.js";
import type { PlannedTask } from "./planner.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import { CivilizationStore } from "./store.js";

const audit = { actor: "orchestrator-config" as const, reason: "water step test" };
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Water four deep with its surface block at y 62, in grass land `bank` blocks higher than that. */
const pool =
  (bank: number, extra?: BlockNameAt | ((x: number, y: number, z: number) => string | undefined)) =>
  (x: number, y: number, z: number): string => {
    const own = extra?.(x, y, z);
    if (own) return own;
    if (Math.hypot(x, z) <= 3) return y > 62 ? "air" : y > 58 ? "water" : "stone";
    return y < 62 + bank ? "dirt" : y === 62 + bank ? "grass_block" : "air";
  };

function scene(
  world: BlockNameAt,
  items: Record<string, number>,
  { delayMs = 100, action = "wander", item = undefined as string | undefined } = {},
) {
  const body = realPhysicsBody(world, { x: 0.5, y: 60, z: 0.5 });
  const server = body.giveBlocks(items, delayMs);
  const { bot } = body;
  Object.assign(bot.game, { dimension: "minecraft:overworld" });
  installSurfaceReflex(bot);
  const store = new CivilizationStore(":memory:");
  cleanups.push(() => {
    body.stop();
    store.close();
  });
  for (const [community, id, name] of [
    ["north", "citizen_atlas", "Atlas"],
    ["south", "citizen_theo", "Theo"],
  ] as const) {
    store.upsertCommunity(community, name, audit);
    store.upsertCitizen({
      id,
      name,
      minecraftUsername: name,
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "online",
    });
    store.addCommunityMember(community, id, audit);
  }
  const runtime = new SettlementRuntime();
  const events = new EventBus();
  const seen: string[] = [];
  events.on((event) => void seen.push(event.type));
  const ctx = {
    bot,
    body: {
      getBot: () => bot,
      position: () => bot.entity.position,
      nearbyEntities: (reach: number) =>
        Object.values(bot.entities)
          .map((mob) => ({ ...mob, distance: mob.position.distanceTo(bot.entity.position) }))
          .filter((mob) => mob.distance <= reach)
          .map((mob) => ({ ...mob, hostile: true })),
      observe: () => ({ nearby: [] }),
      stopPathfinding: () => undefined,
    },
    citizenId: "citizen_atlas",
    timeoutMs: 2_000,
  } as unknown as SkillContext;
  // Refused as "not chosen" once it runs: an action that itself does nothing.
  const plan = { action, item, task: "test", source: "planner", reason: "", goal: "" };
  /** One action, as the manager starts it. */
  const act = async (seconds = 45) => {
    let result: Awaited<ReturnType<typeof executePlan>> | undefined;
    void executePlan(ctx, plan as unknown as PlannedTask, store, events, runtime).then(
      (done) => (result = done),
    );
    for (let i = 0; i < seconds * 20 && !result; i += 1) await vi.advanceTimersByTimeAsync(50);
    return result;
  };
  const settle = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000);
  return { ...body, bot, server, store, runtime, seen, act, settle, items };
}

const ashore = ({ bot }: ReturnType<typeof scene>) =>
  !isSurfacing(bot) && bot.entity.onGround && bot.entity.position.y >= 63;

describe("a pool with banks one block above the water", () => {
  it("is left over one carried block, and only then does the action start", async () => {
    const s = scene(
      pool(1),
      { oak_planks: 20, diamond: 3, cobblestone: 9, dirt: 2 },
      { action: "none" },
    );
    await s.settle(6);
    expect(isSurfacing(s.bot)).toBe(true);
    await s.act();
    expect(s.server.placed).toHaveLength(1);
    expect(s.server.placed[0]).toMatch(/^dirt /);
    expect(ashore(s)).toBe(true);
    expect(s.stats.drownings).toBe(0);
    expect(s.seen).toContain("ActionStarted");
    // From the step an ordinary walk goes on to the land.
    const walk = navigationBackend().navigateToPosition(
      s.bot,
      { x: 9, y: 64, z: 0 },
      { range: 1, timeoutMs: 20_000 },
    );
    await s.settle(22);
    expect(await walk).toMatchObject({ success: true });
  });

  it("is not filled when there is a low shore", async () => {
    const low = pool(1, (x, y, z) => (x >= 4 && z === 0 && y === 63 ? "air" : undefined));
    const s = scene(low, { dirt: 5 }, { action: "none" });
    await s.settle(1.5);
    await s.act();
    expect(s.server.placed).toEqual([]);
    expect(ashore(s)).toBe(true);
  });

  it.each([1_500, 4_000, 7_000])(
    "takes one block when the server answers %i ms late",
    async (delayMs) => {
      const s = scene(pool(1), { dirt: 5 }, { delayMs, action: "none" });
      await s.settle(6);
      await s.act(90);
      await s.act(90);
      await s.settle(20);
      expect(s.server.placed).toHaveLength(1);
      expect(ashore(s)).toBe(true);
      expect(s.stats.drownings).toBe(0);
    },
  );

  it("is left in spite of blows that push the body about and under", async () => {
    const s = scene(pool(1), { dirt: 5 }, { delayMs: 800, action: "none" });
    await s.settle(6);
    s.setAir(60);
    let hits = 0;
    const timer = setInterval(() => {
      if ((hits += 1) > 8) return;
      s.push(hits % 2 ? 0.35 : -0.35, -0.5, 0.25);
      s.hurt(1);
    }, 700);
    cleanups.push(() => clearInterval(timer));
    await s.act(90);
    await s.act(90);
    expect(s.server.placed).toHaveLength(1);
    expect(ashore(s)).toBe(true);
    expect(s.stats.died).toBe(false);
  });

  it("keeps the body afloat when the answer never comes, and tries only that one place again", async () => {
    const s = scene(pool(1), { dirt: 5 }, { action: "none" });
    s.server.answers = false;
    await s.settle(6);
    expect(await s.act(90)).toMatchObject({
      code: "INTERRUPTED",
      error: expect.stringContaining("not placed"),
    });
    expect(s.stats.drownings).toBe(0);
    expect(s.seen).toEqual([]);
    s.server.answers = true;
    await s.act(90);
    expect(s.server.placed).toHaveLength(1);
    expect(ashore(s)).toBe(true);
  });

  // At first the body still floats beside the step, then it has seen the way out, then it is on its way up.
  it.each([0, 50, 100, 200, 300, 500])(
    "places nothing more in the same escape when the step is taken away after %i ms",
    async (stoodMs) => {
      const s = scene(pool(1), { dirt: 5 }, { action: "none" });
      await s.settle(6);
      const running = s.act();
      while (s.server.placed.length === 0) await s.settle(0.05);
      await s.settle(stoodMs / 1_000);
      const [x, y, z] = s.server.placed[0]!.split(" ")[1]!.split(",").map(Number);
      expect(isSurfacing(s.bot)).toBe(true);
      s.setBlock(x!, y!, z!, "water");
      await running;
      const again = await s.act();
      expect(s.server.placed).toHaveLength(1);
      expect(again).toMatchObject({ code: "INTERRUPTED", error: expect.stringContaining("gone") });
      // It knows that it is stuck, so it may eat or swim away from a mob.
      expect(isStranded(s.bot)).toBe(true);
    },
  );
});

const farm = (s: ReturnType<typeof scene>, x: number) =>
  void communityPhysicalState(s.store)
    .forCitizen("citizen_theo")
    .registerAsset("farm", "overworld", { x, y: 63, z: 0 });

it("goes to the far side of the pool when another citizen's farm is on the near side", async () => {
  const s = scene(pool(1), { dirt: 5 }, { action: "none" });
  farm(s, 5);
  await s.settle(6);
  await s.act();
  expect(ashore(s)).toBe(true);
  expect(s.server.placed).toHaveLength(1);
  const x = Number(s.server.placed[0]!.split(" ")[1]!.split(",")[0]);
  expect(5 - x).toBeGreaterThan(5);
});

describe("no step is placed", () => {
  const refusals: Array<[string, string, (s: ReturnType<typeof scene>) => void, BlockNameAt]> = [
    [
      "beside another citizen's farm",
      "property",
      (s) => [-5, 5].forEach((x) => farm(s, x)),
      pool(1),
    ],
    [
      "near a home",
      "home",
      (s) =>
        void s.store.db
          .prepare(
            "INSERT INTO homes (id,dimension,origin_x,origin_y,origin_z,created_at,updated_at) VALUES ('h','overworld',0,64,6,'','')",
          )
          .run(),
      pool(1),
    ],
    [
      "on ground claimed for a building",
      "claimed",
      (s) =>
        void s.runtime.claims.tryClaim(
          GROUND_CLAIM_KIND,
          cellClaimKey(0, 0, 0),
          "citizen_theo",
          9e9,
        ),
      pool(1),
    ],
    [
      "beside a path",
      "dirt_path",
      () => undefined,
      pool(1, (x, y) => (Math.abs(x) === 5 && y === 63 ? "dirt_path" : undefined)),
    ],
    [
      "beside a wall",
      "oak_planks",
      () => undefined,
      pool(1, (x, y, z) => (Math.abs(x) === 5 && z === 0 && y === 64 ? "oak_planks" : undefined)),
    ],
    [
      "in a pool of four blocks",
      "water source",
      () => undefined,
      (x, y, z) =>
        x >= 0 && x <= 1 && z >= 0 && z <= 1
          ? y > 62
            ? "air"
            : y > 58
              ? "water"
              : "stone"
          : y <= 63
            ? "dirt"
            : "air",
    ],
    ["where one block cannot help", "too high for one block", () => undefined, pool(2)],
  ];
  it.each(refusals)("%s", async (_name, reason, prepare, world) => {
    const s = scene(world, { dirt: 5 }, { action: "none" });
    prepare(s);
    await s.settle(6);
    expect(await s.act()).toMatchObject({
      code: "INTERRUPTED",
      retryable: true,
      error: expect.stringContaining(reason),
    });
    expect(s.server.sent).toBe(0);
    expect(s.stats.drownings).toBe(0);
    expect(s.seen).toEqual([]);
  });

  it("without a spare natural block", async () => {
    const s = scene(pool(1), { oak_planks: 9, diamond_block: 2, sand: 4 }, { action: "none" });
    await s.settle(6);
    expect(await s.act()).toMatchObject({
      code: "INTERRUPTED",
      error: expect.stringContaining("no spare dirt or stone"),
    });
    expect(s.server.sent).toBe(0);
  });

  it("with stone that the craft in hand may need, or with blocks held back for a building", async () => {
    const crafting = scene(
      pool(1),
      { cobblestone: 3 },
      { action: "craftItem", item: "stone_pickaxe" },
    );
    await crafting.settle(6);
    expect(await crafting.act()).toMatchObject({ error: expect.stringContaining("no spare") });
    const building = scene(pool(1), { dirt: 3 }, { action: "none" });
    building.runtime
      .forCitizen("citizen_atlas")
      .reservations.reserve("citizen_atlas", "construction", "dirt", 3);
    await building.settle(6);
    expect(await building.act()).toMatchObject({ error: expect.stringContaining("no spare") });
    expect(crafting.server.sent + building.server.sent).toBe(0);
  });
});

describe("afloat between banks too high to climb", () => {
  /** A pool 24 long and 5 wide. */
  const long = (x: number, y: number, z: number) =>
    x >= -4 && x <= 20 && Math.abs(z) <= 2
      ? y > 62
        ? "air"
        : y > 58
          ? "water"
          : "stone"
      : y <= 64
        ? "dirt"
        : "air";
  const mob = (s: ReturnType<typeof scene>, name: string, x: number, y: number, z: number) => {
    const entity = { id: 7, name, type: "hostile", position: new Vec3(x, y, z) };
    (s.bot.entities as Record<number, unknown>)[7] = entity;
    return entity;
  };
  /** As Mineflayer and the server: 1.6 s for a bite, nothing when the hand is let go. */
  const mouth = (s: ReturnType<typeof scene>) => {
    const eaten = { started: 0, stopped: 0, startedUnder: 0 };
    let letGo: () => void = () => undefined;
    Object.assign(s.bot, {
      food: 5,
      usingHeldItem: false,
      deactivateItem: () => {
        s.bot.usingHeldItem = false;
        eaten.stopped += 1;
        letGo();
      },
      consume: () =>
        new Promise<void>((resolve, reject) => {
          eaten.started += 1;
          if (s.eyesUnderWater()) eaten.startedUnder += 1;
          s.bot.usingHeldItem = true;
          const bite = setTimeout(() => {
            s.bot.usingHeldItem = false;
            s.items.bread! -= 1;
            s.bot.food += 5;
            resolve();
          }, 1_600);
          letGo = () => {
            clearTimeout(bite);
            reject(new Error("let go"));
          };
        }),
    });
    return eaten;
  };

  it("eats, once it has its breath, and stays at the surface", async () => {
    const s = scene(long, { bread: 2 }, { action: "eatFood" });
    const eaten = mouth(s);
    await s.settle(1.5);
    const under = s.stats.eyesUnder;
    expect(await s.act()).toMatchObject({ success: true, data: { consumed: true } });
    expect(eaten).toMatchObject({ started: 1, stopped: 0, startedUnder: 0 });
    expect(s.stats.eyesUnder - under).toBeLessThan(40);
    const settled = s.stats.eyesUnder;
    await s.act();
    expect(s.stats.eyesUnder).toBe(settled);
    expect(isSurfacing(s.bot)).toBe(true);
  });

  it("lets go of its food when it is held under, and gets its air first", async () => {
    const s = scene(long, { bread: 2 }, { action: "eatFood" });
    const eaten = mouth(s);
    await s.settle(8);
    const timer = setInterval(() => s.push(0, -0.3, 0), 50);
    cleanups.push(() => clearInterval(timer));
    const meal = s.act(10);
    await s.settle(3);
    clearInterval(timer);
    expect(await meal).toMatchObject({ success: false });
    expect(eaten).toMatchObject({ started: 1, stopped: 1 });
    await s.settle(4);
    expect(s.eyesUnderWater()).toBe(false);
    expect(s.stats.drownings).toBe(0);
  });

  it("swims away from a zombie on the bank along the surface", async () => {
    const s = scene(long, { dirt: 5 }, { action: "flee" });
    await s.settle(8);
    mob(s, "zombie", s.bot.entity.position.x - 4, 65, 0);
    const under = s.stats.eyesUnder;
    expect(await s.act()).toMatchObject({ success: true });
    expect(s.bot.entity.position.x).toBeGreaterThan(12);
    expect(s.stats.eyesUnder).toBe(under);
    expect(s.server.placed).toEqual([]);
  });

  it("does not flee through a waterfall or past the mob, and takes the step instead", async () => {
    // One place in the bank is low enough for a step. At x = 4 water stands head-high across the pool.
    const fall = (x: number, y: number, z: number) => {
      if (x === 4 && y === 63 && Math.abs(z) <= 2) return "water";
      return x === 0 && z === 3 && y === 64 ? "air" : long(x, y, z);
    };
    const s = scene(fall, { dirt: 5 }, { action: "flee" });
    await s.settle(8);
    expect(s.bot.entity.position.x).toBeLessThan(2);
    mob(s, "drowned", -3.5, 62, 0);
    const running = s.act();
    let furthest = -9;
    for (let i = 0; i < 100 && s.server.placed.length === 0; i += 1) {
      await s.settle(0.1);
      furthest = Math.max(furthest, s.bot.entity.position.x);
    }
    await running;
    expect(furthest).toBeLessThan(3);
    expect(s.server.placed).toHaveLength(1);
    expect(s.stats.drownings).toBe(0);
  });

  it("still starts nothing that needs the ground", async () => {
    const s = scene(long, { bread: 2 }, { action: "wander" });
    await s.settle(8);
    expect(await s.act()).toMatchObject({ code: "INTERRUPTED" });
    expect(s.seen).toEqual([]);
  });
});
