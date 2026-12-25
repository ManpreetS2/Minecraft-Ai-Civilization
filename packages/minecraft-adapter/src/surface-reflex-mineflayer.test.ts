/** Mineflayer adds its movement functions only some time after `createBot` returns, when the reflex is already installed. */
import { EventEmitter } from "node:events";
import mineflayer from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, expect, it, vi } from "vitest";
import { installModernMovement } from "./movement-sync.js";
import { installSurfaceReflex, isSurfacing } from "./surface-reflex.js";

afterEach(() => void vi.restoreAllMocks());

it("takes hold of a real Mineflayer bot, bound the way the body binds it", async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const client = Object.assign(new EventEmitter(), {
    version: "1.21.11",
    state: "play",
    write: vi.fn(),
    registerChannel: vi.fn(),
    end: vi.fn(),
  });
  const bot = mineflayer.createBot({ username: "Atlas", version: "1.21.11", client } as never);
  installModernMovement(bot);
  installSurfaceReflex(bot);
  await new Promise((resolve) => bot.once("inject_allowed", () => void setTimeout(resolve, 0)));

  Object.assign(bot, {
    health: 20,
    entity: { position: new Vec3(0.5, 61, 0.5), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    blockAt: (p: Vec3) =>
      p.y < 61
        ? { name: "stone", boundingBox: "block" }
        : { name: p.y < 63 ? "water" : "air", boundingBox: "empty" },
  });
  bot.setControlState("back", true);
  for (let i = 0; i < 25; i += 1) bot.emit("physicsTick");

  expect(isSurfacing(bot)).toBe(true);
  expect(bot.getControlState("jump")).toBe(true);
  expect(bot.getControlState("back")).toBe(false);
  bot.clearControlStates();
  expect(bot.getControlState("jump")).toBe(true);
  bot.emit("end", "test over");
});
