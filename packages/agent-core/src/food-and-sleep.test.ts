import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { eatFood, sleep, smeltItem, type SkillContext } from "@civ/skills";
import { Vec3 } from "vec3";
import { gatherFood } from "./executor.js";

/** Ten hard offline situations around finding food, eating, cooking and beds. */

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

type Item = { name: string; count: number; type: number };

/** A Mineflayer-shaped inventory whose slots mirror the given items. */
function inventoryOf(list: () => Item[]) {
  return {
    items: list,
    get slots() {
      return [...Array<null>(9).fill(null), ...list()];
    },
  };
}

function teleportingNav(move: (to: { x: number; y: number; z: number }) => void) {
  const go = async (_bot: unknown, to: { x: number; y: number; z: number }) => {
    move(to);
    return ok({ position: to, distance: 0 }, 0);
  };
  setNavigationBackend({
    navigateNear: go,
    navigateToPosition: go,
    navigateToInteractWithBlock: go,
  } as unknown as NavigationBackend);
}

/** Berry bushes and animals around one citizen. */
function foodWorld(options: {
  bushes?: Array<{ x: number; age: number }>;
  cow?: { x: number; hits: number };
  calf?: { x: number };
  swimmingCow?: { x: number };
}) {
  const items: Item[] = [];
  const bushes = new Map((options.bushes ?? []).map((b) => [b.x, b.age]));
  const dug: number[] = [];
  const stats = { swings: 0, swingsOutOfReach: 0 };
  type Mob = { id: number; name: string; position: Vec3; health?: number; metadata?: unknown[] };
  const entities: Record<number, Mob> = {};
  const self = new Vec3(0, 64, 0);
  if (options.cow)
    entities[7] = { id: 7, name: "cow", position: new Vec3(options.cow.x, 64, 0), health: 10 };
  if (options.calf) {
    const metadata = [...Array<unknown>(16).fill(undefined), true];
    entities[8] = { id: 8, name: "cow", position: new Vec3(options.calf.x, 64, 0), metadata };
  }
  const wet = options.swimmingCow?.x;
  if (wet !== undefined)
    entities[9] = { id: 9, name: "cow", position: new Vec3(wet, 64, 0), health: 10 };
  const drop = (name: string, count: number) => items.push({ name, count, type: 1 });
  const bot = {
    entity: { position: self },
    entities,
    inventory: inventoryOf(() => items),
    registry: { blocksByName: { sweet_berry_bush: { id: 1 } }, itemsByName: {} },
    findBlocks: () => [...bushes.keys()].map((x) => new Vec3(x, 64, 0)),
    blockAt: (p: { x: number; y: number; z: number }) => {
      const age = p.y === 64 && p.z === 0 ? bushes.get(p.x) : undefined;
      let name = age !== undefined ? "sweet_berry_bush" : p.y < 64 ? "dirt" : "air";
      if (p.x === wet && p.y === 64) name = "water";
      return {
        name,
        position: new Vec3(p.x, p.y, p.z),
        getProperties: () => ({ age }),
        boundingBox: name === "dirt" ? "block" : "empty",
      };
    },
    canDigBlock: () => true,
    dig: async (block: { position: Vec3 }) => {
      const age = bushes.get(block.position.x) ?? 0;
      dug.push(block.position.x);
      bushes.delete(block.position.x);
      if (age >= 2) drop("sweet_berries", age);
    },
    stopDigging: () => undefined,
    lookAt: async () => undefined,
    attack: (target: { id: number; position: Vec3 }) => {
      stats.swings += 1;
      if (self.distanceTo(target.position) > 3.5) {
        stats.swingsOutOfReach += 1;
        return;
      }
      if (stats.swings >= (options.cow?.hits ?? 1)) {
        delete entities[target.id];
        drop("beef", 2);
      }
    },
  };
  teleportingNav((to) => self.set(to.x - 1, 64, to.z));
  const controller = new AbortController();
  const ctx = {
    citizenId: "citizen_a",
    signal: controller.signal,
    bot,
    body: {
      position: () => self,
      nearbyPlayers: () => [],
      nearbyEntities: () =>
        Object.values(entities).map((e) => ({
          ...e,
          type: "mob",
          hostile: false,
          distance: self.distanceTo(e.position),
        })),
      unreachable: { has: () => false, mark: () => undefined },
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    },
  } as unknown as SkillContext;
  return { ctx, items, dug, bushes, stats, controller, entities };
}

describe("finding food", () => {
  it("1: picks the ripe bush and leaves the nearer unripe one growing", async () => {
    const world = foodWorld({
      bushes: [
        { x: 2, age: 0 },
        { x: 6, age: 3 },
      ],
    });
    const result = await gatherFood(world.ctx);
    expect(result.success).toBe(true);
    expect(world.dug).toEqual([6]);
  });

  it("2: hunts when the only bush is unripe", async () => {
    const world = foodWorld({ bushes: [{ x: 2, age: 1 }], cow: { x: 8, hits: 1 } });
    const result = await gatherFood(world.ctx);
    expect(result.success).toBe(true);
    expect(world.dug).toEqual([]);
  });

  it("3: walks to a cow and keeps hitting until it drops meat", async () => {
    const world = foodWorld({ cow: { x: 12, hits: 5 } });
    const result = await gatherFood(world.ctx);
    expect(result.success).toBe(true);
    expect(world.stats.swingsOutOfReach).toBe(0);
    expect(world.items.find((i) => i.name === "beef")?.count).toBe(2);
  });

  it("3b: leaves a calf and a swimming cow alone and takes the grown one on land", async () => {
    const world = foodWorld({ calf: { x: 3 }, swimmingCow: { x: 5 }, cow: { x: 12, hits: 2 } });
    const result = await gatherFood(world.ctx);
    expect(result.success).toBe(true);
    expect(Object.keys(world.entities).sort()).toEqual(["8", "9"]);
  });

  it("4: stops hitting as soon as the hunt is cancelled", async () => {
    const world = foodWorld({ cow: { x: 2, hits: 100 } });
    setTimeout(() => world.controller.abort(), 100);
    const result = await gatherFood(world.ctx);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("CANCELLED");
    expect(world.stats.swings).toBeLessThan(3);
  });
});

describe("eating", () => {
  it("5: eats bread before anything that would make the citizen ill", async () => {
    const items = [
      { name: "pufferfish", count: 1 },
      { name: "rotten_flesh", count: 3 },
      { name: "bread", count: 1 },
    ];
    let held = "";
    const ctx = {
      bot: {
        food: 6,
        inventory: { items: () => items },
        equip: async (item: { name: string }) => {
          held = item.name;
        },
        consume: async () => undefined,
      },
    } as unknown as SkillContext;
    const result = await eatFood(ctx);
    expect(result.success).toBe(true);
    expect(held).toBe("bread");
  });
});

/** A furnace that cooks one item per poll, shared inventory with the citizen. */
function furnaceWorld(start: { fuel?: number; output?: number; broken?: boolean } = {}) {
  const inventory = new Map<string, number>([
    ["beef", 3],
    ["coal", 2],
  ]);
  const slot = { input: 0, fuel: start.fuel ?? 0, output: start.output ?? 0 };
  const add = (name: string, count: number) =>
    inventory.set(name, (inventory.get(name) ?? 0) + count);
  const stack = (name: string, count: number) => (count ? { name, count, type: 1 } : null);
  const window = {
    fuelItem: () => stack("coal", slot.fuel),
    inputItem: () => stack("beef", slot.input),
    outputItem: () => {
      if (!start.broken && slot.input > 0 && slot.fuel > 0) {
        slot.input -= 1;
        slot.output += 1;
      }
      return stack("cooked_beef", slot.output);
    },
    putInput: async (_t: number, _m: null, count: number) => {
      add("beef", -count);
      slot.input += count;
    },
    putFuel: async (_t: number, _m: null, count: number) => {
      add("coal", -count);
      slot.fuel += count;
    },
    takeOutput: async () => {
      add("cooked_beef", slot.output);
      slot.output = 0;
    },
    takeInput: async () => {
      add("beef", slot.input);
      slot.input = 0;
    },
    takeFuel: async () => {
      add("coal", slot.fuel);
      slot.fuel = 0;
    },
    close: () => undefined,
  };
  teleportingNav(() => undefined);
  const ctx = {
    bot: {
      inventory: inventoryOf(() =>
        [...inventory].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: 1 })),
      ),
      registry: { itemsByName: { beef: { id: 1 }, coal: { id: 2 } } },
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: (p: Vec3) => ({ name: "furnace", position: p }),
      openFurnace: async () => window,
      lookAt: async () => undefined,
    },
    body: {},
  } as unknown as SkillContext;
  const cook = () => smeltItem(ctx, "beef", "cooked_beef", 3, { x: 1, y: 64, z: 0 }, 1_500);
  return { inventory, slot, cook };
}

describe("cooking", () => {
  it("6: waits for the whole batch", async () => {
    const world = furnaceWorld();
    const result = await world.cook();
    expect(result.success).toBe(true);
    expect(world.inventory.get("cooked_beef")).toBe(3);
  });

  it("7: leaves fuel that was already in the furnace", async () => {
    const world = furnaceWorld({ fuel: 4 });
    await world.cook();
    expect(world.slot.fuel).toBe(4);
    expect(world.inventory.get("coal")).toBe(2);
  });

  it("7b: does not take food another citizen left in the furnace", async () => {
    const world = furnaceWorld({ output: 5 });
    const result = await world.cook();
    expect(result.success).toBe(false);
    expect(world.slot.output).toBe(5);
    expect(world.inventory.get("beef")).toBe(3);
  });

  it("8: takes its meat and fuel back when the furnace never cooks", async () => {
    const world = furnaceWorld({ broken: true });
    const result = await world.cook();
    expect(result.success).toBe(false);
    expect(world.inventory.get("beef")).toBe(3);
    expect(world.inventory.get("coal")).toBe(2);
  });
});

/** A bed, and a bot that reports waking the way Mineflayer does. */
function bedWorld() {
  const bot = Object.assign(new EventEmitter(), {
    game: { dimension: "overworld" },
    time: { timeOfDay: 14_000 },
    isRaining: false,
    isSleeping: false,
    entity: { position: new Vec3(1.5, 64, 0.5) },
    blockAt: (p: Vec3) => ({ name: "red_bed", position: p }),
    lookAt: async () => undefined,
    sleep: async () => {
      bot.isSleeping = true;
    },
    wake: async () => {
      bot.isSleeping = false;
      bot.emit("wake");
    },
  });
  teleportingNav(() => undefined);
  const controller = new AbortController();
  const ctx = {
    bot,
    signal: controller.signal,
    body: { nearbyEntities: () => [] },
  } as unknown as SkillContext;
  return { bot, controller, rest: () => sleep(ctx, { x: 0, y: 64, z: 0 }) };
}

describe("using a bed", () => {
  it("9: stays in bed until the server ends the night", async () => {
    const world = bedWorld();
    let done = false;
    const resting = world.rest().then((result) => {
      done = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(done).toBe(false);
    expect(world.bot.isSleeping).toBe(true);
    world.bot.isSleeping = false;
    world.bot.emit("wake");
    expect((await resting).success).toBe(true);
  });

  it("10: gets out of bed at once when cancelled", async () => {
    const world = bedWorld();
    const resting = world.rest();
    setTimeout(() => world.controller.abort(), 100);
    const result = await resting;
    expect(result.success).toBe(false);
    expect(world.bot.isSleeping).toBe(false);
    expect(world.bot.listenerCount("wake")).toBe(0);
  });
});
