import type { Bot, ControlState } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";
import { steerToSafety } from "./air-steering.js";
import { cellIsUnsafeToEnter } from "./hazard-nav.js";
import { cellToStepBackTo } from "./route-guard.js";
import { isSurfacing } from "./surface-reflex.js";

/** Slower than this, in blocks per tick, is no push any more. */
const PUSHED = 0.05;
/** Five seconds: longer than any fall that a body survives. */
const MAX_TICKS = 100;
/** How far ahead the body looks, in ticks, so that it does not swing past the ladder. */
const AHEAD = 4;
/** Below this the game lets nobody start to sprint. */
const FOOD_TO_SPRINT = 6;

type Flat = { x: number; z: number };
type Packets = {
  on(
    name: "entity_velocity",
    told: (packet: { entityId: number; velocity: Vec3 }) => void,
  ): unknown;
  on(name: "explosion", told: (packet: { playerKnockback?: Vec3 }) => void): unknown;
};

const installed = new WeakSet<Bot>();

function isClimb(bot: Bot, x: number, y: number, z: number): boolean {
  const name = bot.blockAt(new Vec3Class(x, y, z))?.name;
  return name === "ladder" || name === "vine";
}

/** The middle of the ladder or vine that the body hangs on. */
function climbOf(bot: Bot): Flat | undefined {
  const { position, onGround } = bot.entity;
  const [x, y, z] = [position.x, position.y, position.z].map(Math.floor) as [
    number,
    number,
    number,
  ];
  return !onGround && isClimb(bot, x, y, z) ? { x: x + 0.5, z: z + 0.5 } : undefined;
}

/** Where the body stands, or the middle of the block that still carries it when it leans over an edge. */
function safeSpot(bot: Bot): Vec3 | undefined {
  const { position, onGround } = bot.entity;
  if (!onGround) return undefined;
  const back = cellToStepBackTo(bot, undefined);
  if (back) return { x: back.x + 0.5, y: back.y, z: back.z + 0.5 };
  const cell = {
    x: Math.floor(position.x),
    y: Math.floor(position.y + 0.01),
    z: Math.floor(position.z),
  };
  if (cellIsUnsafeToEnter(bot, cell)) return undefined;
  return { x: position.x, y: position.y, z: position.z };
}

/**
 * What a player's hands do by themselves after a blow: back to the ladder and hold on, or away from the lava or the drop
 * that the push leads to. It only presses keys, only after a push from the server, and lets go as soon as the body
 * stands or hangs safely. On a walk over land the route's own steering does this already (route-guard.ts).
 *
 * Install it after patchMineflayerVelocity: it reads the speed that the push gave the body.
 */
export function installHitReflex(bot: Bot): void {
  const client = (bot as unknown as { _client?: Packets })._client;
  if (installed.has(bot) || !client?.on) return;
  installed.add(bot);

  let ticks = 0;
  let climb: Flat | undefined;
  let safe: Vec3 | undefined;
  let holding = false;

  const walks = () =>
    Boolean((bot as unknown as { pathfinder?: { isMoving(): boolean } }).pathfinder?.isMoving());
  const press = (...keys: ControlState[]) => {
    holding = true;
    for (const key of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
      bot.setControlState(key, keys.includes(key));
  };
  const letGo = () => {
    if (holding) press();
    holding = false;
  };
  const end = () => {
    bot.removeListener("physicsTick", react);
    ticks = 0;
    climb = safe = undefined;
    letGo();
  };
  const goTowards = (at: Flat, ...keys: ControlState[]) => {
    const { x, z } = bot.entity.position;
    void bot.look(Math.atan2(x - at.x, z - at.z), 0, true);
    press("forward", ...keys);
  };

  /** Says whether the body hangs on again. */
  const backToLadder = (to: Flat): boolean => {
    const { position: p, velocity: v } = bot.entity;
    const hangs = climbOf(bot) !== undefined;
    const off = Math.hypot(to.x - p.x - v.x * AHEAD, to.z - p.z - v.z * AHEAD);
    if (hangs && off < 0.25) {
      press("sneak");
      return Math.hypot(v.x, v.z) < PUSHED;
    }
    const at = { x: to.x - v.x * AHEAD, z: to.z - v.z * AHEAD };
    if ((bot.food ?? 20) > FOOD_TO_SPRINT) goTowards(at, "sprint");
    else goTowards(at);
    return false;
  };

  const react = () => {
    const body = bot.entity;
    const takesOff = ticks === 0 && body?.velocity?.y > 0;
    ticks += 1;
    if (!body?.position || bot.health <= 0 || isSurfacing(bot) || ticks > MAX_TICKS) return end();
    if (climb) {
      if ((body.onGround && !takesOff) || backToLadder(climb)) end();
      return;
    }
    if (walks()) {
      if (body.onGround && !takesOff) end();
      return;
    }
    if (steerToSafety(bot, safe, takesOff)) {
      holding = true;
      if ((bot.food ?? 20) <= FOOD_TO_SPRINT) bot.setControlState("sprint", false);
      return;
    }
    letGo();
    if (!body.onGround || takesOff) return;
    const back = cellToStepBackTo(bot, safe);
    if (back) return goTowards({ x: back.x + 0.5, z: back.z + 0.5 });
    if (Math.hypot(body.velocity.x, body.velocity.z) < PUSHED) end();
  };

  const pushed = (speed: Vec3 | undefined) => {
    if (!speed || !bot.entity?.position || Math.hypot(speed.x, speed.z) < PUSHED) return;
    climb = climbOf(bot) ?? climb;
    safe = safeSpot(bot) ?? safe;
    ticks = 0;
    // Heard last, after whatever else sets the keys on this tick.
    bot.removeListener("physicsTick", react);
    bot.on("physicsTick", react);
    // The keys count from the next step of the body on, when it still has a grip.
    react();
  };
  client.on("entity_velocity", ({ entityId, velocity }) => {
    if (entityId === bot.entity?.id) pushed(velocity);
  });
  client.on("explosion", ({ playerKnockback }) => pushed(playerKnockback));
  bot.on("death", end);
  bot.on("end", end);
}
