/**
 * `[diag move]` lines: when the server puts the body back, and when the body presses on without getting anywhere. The
 * server gives no reason for the first and nobody reports the second. Few lines, and nothing but movement in them.
 */
import type { Bot, ControlState } from "mineflayer";

type Point = { x: number; y: number; z: number };
type Client = { on?(event: string, told: (to: Point) => void): void };

const EVERY_MS = 3_000;
const MAX_LINES = 200;
/** Two seconds of a walking key held, and still within this many blocks of where that began. */
const HELD_TICKS = 40;
const HELD_WITHIN = 0.25;
/** Without a walking key for this long the body stands idle: that time is not counted. */
const IDLE_TICKS = 20;
const WALKING: ControlState[] = ["forward", "back", "left", "right"];
/** Frames that only pass a key on. The first other one is who let it go. */
const PASSES_ON =
  /movement-log|setControlState.*(?:surface|lava)-reflex|[\\/]mineflayer[\\/]|node:/;

function caller(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(2);
  const frame = frames.find((line) => !PASSES_ON.test(line)) ?? "";
  return /([\w.-]+?)(?:\.[cm]?[jt]s)?(?:\?[^:]*)?:\d+:\d+\)?$/.exec(frame)?.[1] ?? "unknown";
}

const at = (p: Point) => [p.x, p.y, p.z].map((n) => n.toFixed(5)).join(",");

/** Call it before anything else wraps the body's keys. `sent` is the last position the server was told. */
export function logMovement(bot: Bot, sent: () => Point | undefined): void {
  const client = (bot as unknown as { _client?: Client })._client;
  if (typeof client?.on !== "function" || typeof bot.on !== "function") return;
  let tick = 0;
  let lines = 0;
  let putBack = 0;
  let released: { key: string; by: string; tick: number } | undefined;
  const last = { back: -Infinity, held: -Infinity };

  const watchKeys = () => {
    if (typeof bot.setControlState !== "function") return;
    const press = bot.setControlState.bind(bot);
    bot.setControlState = ((key: ControlState, on: boolean) => {
      if (!on && bot.controlState?.[key]) released = { key, by: caller(), tick };
      press(key, on);
    }) as Bot["setControlState"];
  };
  if (typeof bot.setControlState === "function") watchKeys();
  else bot.once("inject_allowed", watchKeys);

  const say = (kind: keyof typeof last, what: string) => {
    const now = Date.now();
    if (now - last[kind] < EVERY_MS || lines >= MAX_LINES || !bot.entity?.position) return;
    last[kind] = now;
    lines += 1;
    const { position, velocity, onGround } = bot.entity;
    const body = bot.entity as { isCollidedHorizontally?: boolean };
    const keys = Object.entries(bot.controlState ?? {}).filter(([, on]) => on);
    console.log(
      `[diag move] ${what} body=${at(position)} v=${at(velocity)} ground=${onGround} wall=${Boolean(body.isCollidedHorizontally)} keys=${keys.map(([key]) => key).join("+") || "none"} released=${released ? `${released.key} by ${released.by} ${tick - released.tick} ticks ago` : "none"}`,
    );
  };

  // Registered before Mineflayer's own listener, so the body still is where it was.
  client.on("position", (to) => {
    const from = sent();
    // Further than this it is a teleport.
    if (!from || Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) > 1) return;
    putBack += 1;
    say("back", `put back #${putBack} sent=${at(from)} server=${at(to)}`);
  });

  let since: { tick: number; from: Point } | undefined;
  let idle = 0;
  bot.on("physicsTick", () => {
    tick += 1;
    const here = bot.entity?.position;
    if (!here) return;
    const walks = WALKING.some((key) => bot.controlState?.[key]);
    if (!since || Math.hypot(here.x - since.from.x, here.z - since.from.z) > HELD_WITHIN) {
      since = { tick, from: here.clone() };
      idle = 0;
      return;
    }
    if (!walks) {
      idle += 1;
      return;
    }
    // A key let go for a moment at a wall still counts.
    if (idle >= IDLE_TICKS) since.tick += idle;
    idle = 0;
    if (tick - since.tick >= HELD_TICKS) {
      say("held", `no headway for ${tick - since.tick} ticks`);
      since = { tick, from: here.clone() };
    }
  });
}
