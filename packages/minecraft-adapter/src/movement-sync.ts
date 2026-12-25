import type { Bot } from "mineflayer";

type FeatureBot = Bot & {
  supportFeature?: (name: string) => boolean;
  _civModernMovement?: boolean;
};

type ClientBot = {
  _client?: { write?: (name: string, payload?: unknown) => void; state?: string };
};

function clientOf(bot: Bot): ClientBot["_client"] {
  return (bot as unknown as ClientBot)._client;
}

function control(
  bot: Bot,
  name: "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak",
): boolean {
  try {
    return Boolean(bot.getControlState?.(name) ?? bot.controlState?.[name]);
  } catch {
    return false;
  }
}

export function currentPlayerInput(bot: Bot): Record<string, boolean> {
  return {
    forward: control(bot, "forward"),
    backward: control(bot, "back"),
    left: control(bot, "left"),
    right: control(bot, "right"),
    jump: control(bot, "jump"),
    shift: control(bot, "sneak"),
    sprint: control(bot, "sprint"),
  };
}

/** Full 1.21+ player_input. Partial {shift} packets clear jump/forward on Paper. */
export function writePlayerInput(bot: Bot, inputs?: Record<string, boolean>): void {
  const feature = (bot as FeatureBot).supportFeature;
  const client = clientOf(bot);
  if (typeof feature !== "function" || !feature("newPlayerInputPacket") || !client?.write) return;
  if (client.state && client.state !== "play") return;
  try {
    client.write("player_input", { inputs: inputs ?? currentPlayerInput(bot) });
  } catch {
    // protocol without this packet
  }
}

export function writeTickEnd(bot: Bot): void {
  const feature = (bot as FeatureBot).supportFeature;
  const client = clientOf(bot);
  if (typeof feature !== "function" || !feature("sendsClientTickEndPacket") || !client?.write)
    return;
  if (client.state && client.state !== "play") return;
  try {
    client.write("tick_end", {});
  } catch {
    // older protocol
  }
}

export function writePlayerLoaded(bot: Bot): void {
  const feature = (bot as FeatureBot).supportFeature;
  const client = clientOf(bot);
  if (typeof feature !== "function" || !feature("sendsPlayerLoadedPacket") || !client?.write)
    return;
  try {
    client.write("player_loaded");
  } catch {
    // older protocol
  }
}

/**
 * The game keeps a player's width as a 32-bit number, a hair over 0.6. Mineflayer's physics uses 0.6, so a body that
 * touches a wall is 0.00000001 blocks inside it for the server, which puts it back without a message, each time.
 */
const PLAYER_HALF_WIDTH = Math.fround(0.6) / 2;

function useGameWidth(bot: Bot): void {
  const { physics } = bot as unknown as { physics?: { playerHalfWidth?: number } };
  if (physics?.playerHalfWidth) physics.playerHalfWidth = PLAYER_HALF_WIDTH;
}

const PUT_BACK_LOG_MS = 2_000;
type Point = { x: number; y: number; z: number };

/** The server gives no reason when it refuses a movement. Without this line nobody would know that it did. */
function reportPutBack(bot: Bot, sent: () => Point | undefined): void {
  const client = clientOf(bot) as
    { on?(event: string, told: (to: Point) => void): void } | undefined;
  if (typeof client?.on !== "function") return;
  const say = (p: Point) => [p.x, p.y, p.z].map((n) => n.toFixed(7)).join(",");
  let count = 0;
  let last = 0;
  client.on("position", (to) => {
    const from = sent();
    // Further than this it is a teleport.
    if (!from || Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) > 1) return;
    count += 1;
    if (Date.now() - last < PUT_BACK_LOG_MS) return;
    last = Date.now();
    console.log(
      `[diag move] server put the body back from ${say(from)} to ${say(to)} (${count} so far)`,
    );
  });
}

/**
 * Mineflayer 4.39 never reports the held keys (`player_input`) but for sneak, and that packet clears jump and forward.
 * Paper 1.21.11 needs them for jumps and sprints to match the client's movement, so all keys are sent every tick.
 * Mineflayer itself ends each tick with one `tick_end`: nothing may be added to that.
 */
export function installModernMovement(bot: Bot): void {
  const tagged = bot as FeatureBot;
  if (tagged._civModernMovement) return;
  tagged._civModernMovement = true;

  // Mineflayer adds its physics only after `createBot` has returned.
  useGameWidth(bot);
  if (typeof bot.once === "function") bot.once("inject_allowed", () => useGameWidth(bot));

  let sent: Point | undefined;
  reportPutBack(bot, () => sent);
  const client = clientOf(bot);
  const originalWrite = client?.write?.bind(client);
  if (client && originalWrite) {
    client.write = ((name: string, payload?: unknown) => {
      let nextPayload = payload;
      if (name === "player_input") {
        const given =
          payload && typeof payload === "object" && "inputs" in (payload as object)
            ? ((payload as { inputs?: Record<string, boolean> }).inputs ?? {})
            : {};
        nextPayload = { inputs: { ...currentPlayerInput(bot), ...given } };
      }
      if (name === "position" || name === "position_look") {
        const { x, y, z } = payload as Point;
        sent = { x, y, z };
      }
      return originalWrite(name, nextPayload);
    }) as NonNullable<ClientBot["_client"]>["write"];
  }

  if (typeof bot.on === "function") {
    bot.on("physicsTick", () => {
      writePlayerInput(bot);
    });
    bot.on("spawn", () => writePlayerLoaded(bot));
    bot.on("forcedMove", () => writePlayerLoaded(bot));
  }
}
