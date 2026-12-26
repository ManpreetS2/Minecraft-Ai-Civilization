/** Chests, tables and furnaces whose window is late, refused or closed: Mineflayer's own bot against a model of the server. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { craftItem } from "./inventory.js";
import { depositItem, withdrawItem } from "./inventory-service.js";
import { smeltItem } from "./furnace.js";
import {
  createPaperServer,
  standStill,
  walkAgain,
  type PaperOptions,
} from "./testing/paper-server.js";

const at = { x: 9, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;

async function start(block: string, inventory: NonNullable<PaperOptions["inventory"]>) {
  server = await createPaperServer({ inventory, blocks: [{ at, name: block }] });
  return server;
}
const abortAfter = (ms: number) => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), ms);
  server.ctx.signal = abort.signal;
};
/** Nothing is lost, and client and server agree, with no window left open on either side. */
async function expectHeld(held: Record<string, number>) {
  await server.settle(300);
  expect(server.held()).toEqual(held);
  expect(server.believed()).toEqual(held);
  expect([server.thrown, server.stranded()]).toEqual([[], []]);
  expect([server.windowOpen(), server.bot.currentWindow]).toEqual([false, null]);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  standStill();
});
afterEach(async () => {
  await server.stop();
  walkAgain();
  vi.restoreAllMocks();
});

describe("chest", () => {
  const logs = { 36: { name: "oak_log", count: 10 } };

  it("moves items both ways", async () => {
    await start("chest", logs);
    expect(await depositItem(server.ctx, "oak_log", 6, at)).toMatchObject({
      success: true,
      data: { deposited: 6 },
    });
    expect(await withdrawItem(server.ctx, "oak_log", 2, at)).toMatchObject({
      success: true,
      data: { count: 2 },
    });
    expect(server.chest(at)).toEqual({ oak_log: 4 });
    await expectHeld({ oak_log: 6 });
  }, 15_000);

  it("does not claim a deposit the server refused", async () => {
    await start("chest", logs);
    server.rules.refuseClicks = true;
    const result = await depositItem(server.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "DEPOSIT_FAILED" });
    await expectHeld({ oak_log: 10 });
  }, 15_000);

  it("does not claim a withdrawal the server refused", async () => {
    await start("chest", {});
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    server.rules.refuseClicks = true;
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result.success).toBe(false);
    expect(server.chest(at)).toEqual({ oak_log: 10 });
    await expectHeld({});
  }, 15_000);

  it.each([1, 2])(
    "does not claim a deposit when the chest closes by itself at click %i",
    async (click) => {
      await start("chest", logs);
      server.rules.closeAtClick = click;
      const result = await depositItem(server.ctx, "oak_log", 10, at);
      expect(result).toMatchObject({ success: false, error: "The chest was closed meanwhile" });
      expect(server.chest(at)).toEqual({});
      await expectHeld({ oak_log: 10 });
    },
    15_000,
  );

  it("stops waiting when interrupted, and does not leave the late chest open", async () => {
    await start("chest", logs);
    server.rules.openDelayMs = 1_000;
    abortAfter(100);
    const started = Date.now();
    const result = await depositItem(server.ctx, "oak_log", 10, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    expect(Date.now() - started).toBeLessThan(700);
    await server.settle(1_200);
    await expectHeld({ oak_log: 10 });
  }, 15_000);

  it("takes items onto a stack that has room when no slot is free", async () => {
    const full = Object.fromEntries(
      Array.from({ length: 36 }, (_, i) => [i + 9, { name: "dirt", count: 64 }]),
    );
    await start("chest", { ...full, 20: { name: "oak_log", count: 5 } });
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result).toMatchObject({ success: true, data: { count: 4 } });
    expect(server.chest(at)).toEqual({ oak_log: 6 });
    await expectHeld({ dirt: 35 * 64, oak_log: 9 });
  }, 15_000);
});

describe("what a chest move is counted from", () => {
  const logs = { 36: { name: "oak_log", count: 10 } };
  const deposit = (count = 6) => depositItem(server.ctx, "oak_log", count, at);
  /** From now on the server gets no clicks at all, so nothing moves and nothing is answered. */
  const loseClicks = () => {
    const client = server.client as unknown as { write(name: string, packet: unknown): void };
    const write = client.write;
    client.write = (name, packet) => (name === "window_click" ? undefined : write(name, packet));
    return () => void (client.write = write);
  };
  /** The server handles the clicks, but its answers in the window never arrive. */
  const loseAnswers = () => {
    const client = server.client as unknown as { emit(name: string, ...rest: unknown[]): boolean };
    const emit = client.emit.bind(client);
    let window = 0;
    let opened = 0;
    client.emit = (name, ...rest) => {
      const packet = rest[0] as { windowId?: number };
      if (name === "open_window") {
        window = packet.windowId!;
        opened = server.sent.length;
      }
      const answer = name === "set_slot" || name === "window_items";
      // What the chest held when it opened still arrives; other packets are sent all the time.
      const clicked = server.sent.slice(opened).some((sent) => sent.name === "window_click");
      if (answer && packet.windowId === window && clicked) return true;
      return emit(name, ...rest);
    };
    return () => void (client.emit = emit);
  };

  it("claims nothing when the first chest of a connection never answers", async () => {
    await start("chest", logs);
    loseClicks();
    const result = await deposit();
    expect(result).toMatchObject({ success: false });
    expect(server.chest(at)).toEqual({});
    expect(server.held()).toEqual({ oak_log: 10 });
  }, 20_000);

  it("looks again and counts what really moved when the answers were lost", async () => {
    await start("chest", logs);
    loseAnswers();
    expect(await deposit()).toMatchObject({ success: true, data: { deposited: 6 } });
    expect(server.chest(at)).toEqual({ oak_log: 6 });
  }, 20_000);

  it("a second try after an unconfirmed one moves only what is still missing", async () => {
    await start("chest", logs);
    const heal = loseAnswers();
    server.client.once("open_window", () => (server.rules.ignoreOpen = true));
    const first = await deposit();
    expect(first).toMatchObject({
      success: false,
      code: "DEPOSIT_FAILED",
      error: "The server has not confirmed whether the oak_log went into the chest",
    });
    heal();
    server.rules.ignoreOpen = false;
    expect(await deposit()).toMatchObject({ success: true, data: { deposited: 6 } });
    expect(server.chest(at)).toEqual({ oak_log: 6 });
    await expectHeld({ oak_log: 4 });
  }, 30_000);

  it("counts what left the citizen when someone empties the chest at once", async () => {
    await start("chest", logs);
    const emptied = setInterval(() => {
      if (server.chest(at).oak_log === 6 && server.held().oak_log === 4) server.fill(at, {});
    }, 1);
    const result = await deposit();
    clearInterval(emptied);
    expect(result).toMatchObject({
      success: true,
      data: {
        deposited: 6,
        citizenAfter: 4,
        containerAfter: 0,
        note: "6 left the inventory, the chest no longer holds them",
      },
    });
  }, 20_000);

  it.each(["chest", "furnace", "crafting_table"])(
    "tells of a death while the %s was open, and claims nothing",
    async (block) => {
      await start(block, {
        36: { name: "raw_iron", count: 3 },
        37: { name: "coal", count: 2 },
        38: { name: "oak_planks", count: 10 },
      });
      server.rules.cookMs = 60_000;
      // As a server does: the window closes, and everything carried falls to the ground.
      const die = () => {
        server.closeFromServer();
        for (const slot of [36, 37, 38]) server.give(slot, null);
        server.client.emit("update_health", { health: 0, food: 20, foodSaturation: 5 });
        server.client.emit("update_health", { health: 20, food: 20, foodSaturation: 5 });
      };
      const clicks = () => server.sent.filter(({ name }) => name === "window_click").length;
      const after = block === "furnace" ? 5 : 1;
      let started: number | undefined;
      const watch = setInterval(() => {
        if (!server.windowOpen()) return;
        started ??= clicks();
        if (clicks() < started + after) return;
        clearInterval(watch);
        die();
      }, 1);
      const began = Date.now();
      const { ctx } = server;
      const result =
        block === "chest"
          ? await depositItem(ctx, "oak_planks", 6, at)
          : block === "furnace"
            ? await smeltItem(ctx, "raw_iron", "iron_ingot", 3, at)
            : await craftItem(ctx, "chest", 1, at);
      clearInterval(watch);
      expect(result.success).toBe(false);
      expect(result).toHaveProperty("error", expect.stringMatching(/The citizen died meanwhile/));
      expect(Date.now() - began).toBeLessThan(6_000);
      await server.settle(300);
      expect(server.believed()).toEqual(server.held());
      expect([server.windowOpen(), server.bot.currentWindow]).toEqual([false, null]);
    },
    15_000,
  );

  it("a second withdrawal takes only what is still missing", async () => {
    await start("chest", {});
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    const heal = loseAnswers();
    server.client.once("open_window", () => (server.rules.ignoreOpen = true));
    const first = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(first).toMatchObject({ success: false, code: "WITHDRAW_FAILED" });
    heal();
    server.rules.ignoreOpen = false;
    const second = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(second).toMatchObject({ success: true, data: { count: 4 } });
    expect(server.chest(at)).toEqual({ oak_log: 6 });
    await expectHeld({ oak_log: 4 });
  }, 30_000);

  it("does not take logs from the ground for logs from a chest that closed", async () => {
    await start("chest", { 36: { name: "oak_log", count: 1 } });
    server.fill(at, { 0: { name: "oak_log", count: 10 } });
    server.rules.closeAtClick = 1;
    server.client.once("close_window", () =>
      setTimeout(() => server.give(37, { name: "oak_log", count: 4 }), 20),
    );
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result).toMatchObject({ success: false, error: "The chest was closed meanwhile" });
    expect(server.chest(at)).toEqual({ oak_log: 10 });
  }, 20_000);
});

describe("a withdrawal while others use the chest", () => {
  const logs = (count: number) => ({ name: "oak_log", count });
  /** The first click on a part of a stack takes it in hand, the second puts some of it down. */
  const before = (click: 1 | 2, act: () => void) => {
    server.rules.beforeClick = (now) => {
      if (now === click) act();
    };
  };

  it.each([4, 8, 20])(
    "counts all 8 it took while %i of the same are put in through the other half",
    async (added) => {
      await start("chest", {});
      server.fill(at, { 0: logs(10) });
      before(2, () => server.fill(at, { 5: logs(added) }));
      const result = await withdrawItem(server.ctx, "oak_log", 8, at);
      expect(result).toMatchObject({ success: true, data: { count: 8 } });
      expect(server.chest(at)).toEqual({ oak_log: 2 + added });
      await expectHeld({ oak_log: 8 });
    },
    15_000,
  );

  it("does not count logs it picks up meanwhile", async () => {
    await start("chest", { 36: logs(1) });
    server.fill(at, { 0: logs(3) });
    before(1, () => {
      server.pickUp(logs(5));
      server.fill(at, { 0: logs(3), 5: logs(9) });
    });
    const result = await withdrawItem(server.ctx, "oak_log", 3, at);
    expect(result).toMatchObject({ success: true, data: { count: 3, citizenAfter: 9 } });
    await expectHeld({ oak_log: 9 });
  }, 15_000);

  it("claims nothing when another was first at the stack, whatever it picks up", async () => {
    await start("chest", {});
    server.fill(at, { 0: logs(10) });
    before(1, () => {
      server.fill(at, {});
      server.pickUp(logs(3));
    });
    const result = await withdrawItem(server.ctx, "oak_log", 4, at);
    expect(result).toMatchObject({ success: false, code: "VERIFY_FAILED" });
    await expectHeld({ oak_log: 3 });
  }, 15_000);

  const others = (without: number) =>
    Object.fromEntries(
      Array.from({ length: 27 }, (_, slot) => [slot, { name: "dirt", count: 64 }]).filter(
        ([slot]) => slot !== without,
      ),
    ) as Record<number, { name: string; count: number }>;
  const cobble = { name: "cobblestone", count: 3 };

  it.each([
    ["the same item", { name: "oak_log", count: 64 }],
    ["another item", cobble],
  ])(
    "throws nothing away when %s fills the slot of a full chest before the rest is back",
    async (_what, theirs) => {
      await start("chest", {});
      server.fill(at, { ...others(5), 5: logs(64) });
      before(2, () => server.fill(at, { ...others(5), 5: theirs }));
      const result = await withdrawItem(server.ctx, "oak_log", 8, at);
      // There is no room left for the rest, so the citizen keeps it, and hears so.
      expect(server.chest(at)).toEqual({ dirt: 26 * 64, [theirs.name]: theirs.count });
      await expectHeld({ oak_log: 64 });
      expect(result).toMatchObject({ success: true, data: { count: 64 } });
    },
    15_000,
  );

  it("gives back another's item that came in hand with the last click", async () => {
    await start("chest", {});
    server.fill(at, { 0: logs(64) });
    before(2, () => server.fill(at, { 0: cobble }));
    const result = await withdrawItem(server.ctx, "oak_log", 8, at);
    expect(result).toMatchObject({ success: true, data: { count: 8 } });
    expect(server.chest(at)).toEqual({ oak_log: 56, cobblestone: 3 });
    await expectHeld({ oak_log: 8 });
  }, 15_000);

  it("leaves no time to fill the slot of a full chest while a part is taken", async () => {
    await start("chest", {});
    server.fill(at, { ...others(5), 5: logs(64) });
    before(1, () => {
      // Seen by the citizen before it would put the rest back, had it waited with the stack in hand.
      const free = () => !server.chest(at).oak_log;
      setTimeout(() => free() && server.fill(at, { ...others(5), 5: logs(64) }), 20);
    });
    const result = await withdrawItem(server.ctx, "oak_log", 8, at);
    await expectHeld({ oak_log: 8 });
    expect(result).toMatchObject({ success: true, data: { count: 8 } });
    expect(server.chest(at)).toEqual({ dirt: 26 * 64, oak_log: 56 });
  }, 15_000);

  it("waits for nothing while it has the stack in hand", async () => {
    await start("chest", {});
    server.fill(at, { 5: logs(64) });
    const clicks = () =>
      server.sent.filter(({ name, packet }) => name === "window_click" && packet.slot >= 0).length;
    let sentByFirst = 0;
    before(1, () => (sentByFirst = clicks()));
    await withdrawItem(server.ctx, "oak_log", 8, at);
    expect(sentByFirst).toBe(clicks());
    await expectHeld({ oak_log: 8 });
  }, 15_000);

  it("counts what a chest that closes hands over", async () => {
    await start("chest", {});
    server.fill(at, { 5: logs(64) });
    server.rules.closeAtClick = 3;
    const result = await withdrawItem(server.ctx, "oak_log", 8, at);
    expect(result).toMatchObject({ success: true, data: { count: server.held().oak_log } });
    expect(server.held().oak_log! + server.chest(at).oak_log!).toBe(64);
  }, 15_000);

  it("splits a stack when neither the chest nor the citizen has a free slot", async () => {
    const mine = Object.fromEntries(
      Array.from({ length: 36 }, (_, i) => [i + 9, { name: "dirt", count: 64 }]),
    );
    await start("chest", { ...mine, 20: logs(5) });
    server.fill(at, { ...others(5), 5: logs(64) });
    const result = await withdrawItem(server.ctx, "oak_log", 8, at);
    expect(result).toMatchObject({ success: true, data: { count: 8 } });
    await expectHeld({ dirt: 35 * 64, oak_log: 13 });
  }, 15_000);
});

describe("crafting table", () => {
  const planks = { 36: { name: "oak_planks", count: 10 } };

  it("waits for a table that opens late instead of crafting after a reported failure", async () => {
    await start("crafting_table", planks);
    server.rules.openDelayMs = 7_000;
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({ success: true, data: { count: 1 } });
    await expectHeld({ oak_planks: 2, chest: 1 });
  }, 20_000);

  it("crafts nothing after it was interrupted while the table opened", async () => {
    await start("crafting_table", planks);
    server.rules.openDelayMs = 1_000;
    abortAfter(300);
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    await server.settle(2_000);
    await expectHeld({ oak_planks: 10 });
  }, 15_000);

  it("says that the table closed, and gives everything back", async () => {
    await start("crafting_table", planks);
    server.rules.closeAtClick = 4;
    const started = Date.now();
    const result = await craftItem(server.ctx, "chest", 1, at);
    expect(result).toMatchObject({
      success: false,
      code: "CRAFT_FAILED",
      error: "Couldn't craft chest: The crafting table was closed meanwhile",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expectHeld({ oak_planks: 10 });
  }, 15_000);
});

it("a hand craft waits for the server's inventory on a slow connection", async () => {
  await start("stone", { 36: { name: "oak_log", count: 2 } });
  server.rules.latencyMs = 800;
  const result = await craftItem(server.ctx, "oak_planks", 1);
  expect(result).toMatchObject({ success: true, data: { count: 4 } });
  await server.settle(3_000);
  await expectHeld({ oak_log: 1, oak_planks: 4 });
}, 30_000);

describe("furnace", () => {
  const ore = { 36: { name: "raw_iron", count: 3 }, 37: { name: "coal", count: 2 } };

  it("opens again when it closes while cooking", async () => {
    await start("furnace", ore);
    setTimeout(() => server.closeFromServer(), 350);
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
    expect(result).toMatchObject({ success: true, data: { produced: 3 } });
    await expectHeld({ coal: 1, iron_ingot: 3 });
  }, 15_000);

  it("goes on while the server has told of the used ore, but not yet of the ingot", async () => {
    await start("furnace", ore);
    server.rules.cookMs = 400;
    const client = server.client as unknown as { emit(name: string, ...rest: unknown[]): boolean };
    const emit = client.emit.bind(client);
    client.emit = (name, ...rest) => {
      const { windowId, slot } = rest[0] as { windowId?: number; slot?: number };
      if (name !== "set_slot" || !windowId || slot !== 2) return emit(name, ...rest);
      return Boolean(setTimeout(() => emit(name, ...rest), 300));
    };
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
    expect(result).toMatchObject({ success: true, data: { produced: 3 } });
  }, 15_000);

  it("takes its items back when interrupted just as it closes", async () => {
    await start("furnace", ore);
    setTimeout(() => server.closeFromServer(), 350);
    abortAfter(350);
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
    expect(result).toMatchObject({ success: false, code: "CANCELLED" });
    await server.settle(300);
    const held = server.held();
    expect((held.raw_iron ?? 0) + (held.iron_ingot ?? 0)).toBe(3);
    await expectHeld(held);
  }, 15_000);

  it.each<Record<number, { name: string; count: number }>>([
    { 0: { name: "raw_gold", count: 8 }, 1: { name: "charcoal", count: 5 } },
    { 0: { name: "raw_iron", count: 8 }, 1: { name: "coal", count: 5 } },
    { 0: { name: "raw_iron", count: 2 }, 1: { name: "coal", count: 1 } },
    { 2: { name: "iron_ingot", count: 5 } },
  ])(
    "takes nothing when someone emptied the furnace and used it: %j",
    async (theirs) => {
      await start("furnace", ore);
      server.rules.cookMs = 60_000;
      setTimeout(() => {
        server.closeFromServer();
        server.fill(at, theirs);
      }, 700);
      const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
      expect(result).toMatchObject({
        success: false,
        error: "The furnace no longer holds exactly what was put in; taking nothing",
      });
      const bag: Record<string, number> = {};
      for (const { name, count } of Object.values(theirs)) bag[name] = count;
      expect(server.chest(at)).toEqual(bag);
      await expectHeld({ coal: 1 });
    },
    15_000,
  );

  it.each([
    ["all of the ore", 3, 2],
    ["part of the ore", 1, 1],
  ])(
    "leaves the other's items when two fill one empty furnace at once: %s",
    async (_what, count, coal) => {
      await start("furnace", ore);
      server.rules.cookMs = 60_000;
      const theirs = { 0: { name: "raw_iron", count: 4 }, 1: { name: "coal", count: coal } };
      server.rules.beforeClick = (click) => {
        if (click === 1) server.fill(at, theirs);
      };
      const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", count, at, 500);
      await server.settle(300);
      expect(server.chest(at).raw_iron).toBe(4 + count);
      expect(server.held()).toMatchObject(
        count < 3 ? { raw_iron: 3 - count, coal: 1 } : { coal: 1 },
      );
      expect(result).toMatchObject({
        success: false,
        error:
          "Someone else filled the furnace at the same moment; the raw_iron and coal put in are still inside, mixed with theirs",
      });
    },
    15_000,
  );

  it.each([1, 2])(
    "cooks its own ore on when only %i coal came in beside its own",
    async (coal) => {
      await start("furnace", ore);
      server.rules.beforeClick = (click) => {
        // The fourth click puts this citizen's coal in.
        const theirs = { 0: { name: "raw_iron", count: 3 }, 1: { name: "coal", count: coal } };
        if (click === 4) server.fill(at, theirs);
      };
      const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 3, at);
      expect(result).toMatchObject({ success: true, data: { produced: 3 } });
      expect(server.chest(at)).toEqual({ coal });
      await expectHeld({ coal: 1, iron_ingot: 3 });
    },
    15_000,
  );

  it("does not wait for food the furnace never took", async () => {
    await start("furnace", ore);
    server.rules.refuseClicks = true;
    const started = Date.now();
    const result = await smeltItem(server.ctx, "raw_iron", "iron_ingot", 1, at);
    expect(result).toMatchObject({
      success: false,
      error: "The furnace did not take the raw_iron",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expectHeld({ raw_iron: 3, coal: 2 });
  }, 15_000);
});
