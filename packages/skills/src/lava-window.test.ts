/** Lava comes while a chest is in use that the server has closed: Mineflayer's own bot and windows. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isLeavingLava } from "@civ/minecraft-adapter";
import { createPaperServer } from "./testing/paper-server.js";
import { WindowSession, type OpenedWindow } from "./window-session.js";

const chest = { x: 9, y: 64, z: 8 };
let server: Awaited<ReturnType<typeof createPaperServer>>;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  await server.stop();
  vi.restoreAllMocks();
});

it.each([
  ["the server closed it before", true],
  ["the reflex closes it", false],
])(
  "a window kept by its session is closed at most once, and its old slots go nowhere (%s)",
  async (_name, byServer) => {
    server = await createPaperServer({
      inventory: { 36: { name: "oak_log", count: 10 } },
      blocks: [{ at: chest, name: "chest" }],
    });
    const { bot } = server;
    const closes = () => server.sent.filter(({ name }) => name === "close_window").length;
    const session = await WindowSession.open(
      server.ctx,
      "chest",
      () =>
        bot.openContainer(
          bot.blockAt(bot.entity.position.offset(1, 0, 0))!,
        ) as Promise<OpenedWindow>,
    );
    await server.settle();
    if (byServer) {
      server.closeFromServer();
      await server.settle();
      server.give(37, { name: "dirt", count: 5 });
      await server.settle();
    }
    server.setBlock({ x: 6, y: 64, z: 8 }, "lava");
    await server.settle();
    // Physics is off in this model: these are the ticks that the reflex counts.
    const pass = (ticks: number) => {
      for (let i = 0; i < ticks; i += 1) bot.emit("physicsTick");
    };
    pass(20);
    expect(isLeavingLava(bot)).toBe(true);
    if (!byServer) {
      pass(26);
      await server.settle();
      server.give(37, { name: "dirt", count: 5 });
      await server.settle();
    }
    pass(40);
    expect(server.believed()).toEqual({ oak_log: 10, dirt: 5 });
    // The skill has not finished: its window is still there for the clicks that are on their way.
    expect(bot.currentWindow).toBe(session.window);
    expect(isLeavingLava(bot)).toBe(true);
    expect(bot.getControlState("forward")).toBe(true);
    expect(closes()).toBe(byServer ? 0 : 1);
    await session.finish();
    expect(bot.currentWindow).toBeNull();
  },
  15_000,
);
