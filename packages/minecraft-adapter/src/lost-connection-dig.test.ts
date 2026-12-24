/** A dig in progress when the connection drops must end, or the citizen stays busy with it for the rest of the run. */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mineflayer, { type Bot } from "mineflayer";
import { afterEach, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { loadConfig } from "@civ/shared";
import { MinecraftBody } from "./minecraft-body.js";

/** Mineflayer's own digging, on a bot without a server. */
const installDigging = createRequire(import.meta.url)("mineflayer/lib/plugins/digging.js") as (
  bot: unknown,
) => void;

const DIG_MS = 7_500;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("ends a dig that the reconnect cuts off", async () => {
  vi.useFakeTimers();
  const position = new Vec3(1, 64, 0);
  const bot = Object.assign(new EventEmitter(), {
    _client: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
    _nextSequence: () => 1,
    _getBlockAtEyeLevel: () => null,
    // As in Mineflayer: the finished dig is applied to the bot's own copy of the world.
    _updateBlockState: () => void bot.emit(`blockUpdate:${position}`, null, { type: 0 }),
    entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62, onGround: true, effects: {} },
    game: { gameMode: "survival" },
    heldItem: null,
    inventory: { slots: [] },
    getEquipmentDestSlot: () => 5,
    blockAt: () => null,
    world: { raycast: () => null },
    lookAt: async () => undefined,
    swingArm: () => undefined,
    clearControlStates: () => undefined,
    setControlState: () => undefined,
    quit: () => undefined,
  });
  installDigging(bot);
  const create = vi.spyOn(mineflayer, "createBot").mockImplementation(() => {
    const next = { _client: new EventEmitter(), quit: () => undefined };
    return Object.assign(new EventEmitter(), next) as unknown as Bot;
  });
  const lockDir = mkdtempSync(join(tmpdir(), "civ-dig-"));
  const body = new MinecraftBody({ username: "Digger", config: loadConfig({}), lockDir });
  const internal = body as unknown as { bindBot(b: unknown): void; bot: unknown };
  internal.bindBot(bot);
  internal.bot = bot;

  let ended = "";
  const block = { position, diggable: true, digTime: () => DIG_MS };
  const dig = (bot as unknown as Bot).dig(block as unknown as Parameters<Bot["dig"]>[0], true);
  void dig.then(
    () => (ended = "done"),
    (error: unknown) => (ended = String(error)),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  expect(ended).toBe("");

  bot.emit("end", "socketClosed");
  await vi.advanceTimersByTimeAsync(DIG_MS * 10);
  expect(create).toHaveBeenCalled();
  expect(ended).toBe("Error: Digging aborted");
  await body.disconnect();
  rmSync(lockDir, { recursive: true, force: true });
});
