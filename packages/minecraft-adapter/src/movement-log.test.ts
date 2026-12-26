import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { logMovement } from "./movement-log.js";

let log: { mock: { calls: unknown[][] } };
beforeEach(() => {
  log = vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function body() {
  const controlState: Record<string, boolean> = {};
  const position = new Vec3(0.5, 64, 0.5);
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    controlState,
    entity: { position, velocity: new Vec3(0, 0, 0), onGround: true },
    setControlState: (key: string, on: boolean) => {
      controlState[key] = on;
    },
  });
  logMovement(bot as unknown as Bot, () => undefined);
  /** So many ticks with the walking key held or not, each moving the body this far. */
  const pass = (ticks: number, walks: boolean, step = 0) => {
    bot.setControlState("forward", walks);
    for (let i = 0; i < ticks; i += 1) {
      position.x += step;
      bot.emit("physicsTick");
    }
  };
  const said = () =>
    log.mock.calls.map(([line]) => /no headway for \d+ ticks/.exec(`${line}`)?.[0]);
  return { pass, said };
}

it("does not take standing idle for getting nowhere", () => {
  const { pass, said } = body();
  pass(20, true, 0.2);
  pass(320, false);
  pass(20, true, 0.1);
  pass(320, false);
  pass(20, true, 0.1);
  expect(said()).toEqual([]);
});

it("reports a stall after idling on the 40th tick of walking", () => {
  const { pass, said } = body();
  pass(320, false);
  pass(39, true);
  expect(said()).toEqual([]);
  pass(1, true);
  expect(said()).toEqual(["no headway for 40 ticks"]);
});

it("still counts a key let go for a moment at a wall", () => {
  const { pass, said } = body();
  pass(1, true, 0.3);
  pass(15, true);
  pass(10, false);
  pass(14, true);
  expect(said()).toEqual([]);
  pass(1, true);
  expect(said()).toEqual(["no headway for 40 ticks"]);
});

it("adds up the walking on both sides of a long pause", () => {
  const { pass, said } = body();
  pass(1, true, 0.3);
  pass(30, true);
  pass(100, false);
  pass(9, true);
  expect(said()).toEqual([]);
  pass(1, true);
  expect(said()).toEqual(["no headway for 40 ticks"]);
});
