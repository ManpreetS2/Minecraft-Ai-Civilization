import type { Vec3 } from "@civ/shared";
import type { SkillContext } from "./context.js";

type Bot = SkillContext["bot"];
type Stack = { name: string; count: number } | null | undefined;
type Try = {
  name: string;
  at: number;
  /** The hotbar slot it was placed from, once the request has left. */
  slot?: number;
  /** Something else that can use up an item has been sent since: a shrinking stack no longer tells. */
  closed: boolean;
  /** Our own stack lost one item in answer to it. */
  paid: boolean;
  seen: boolean;
};

/** The stack is reported within a tick or two of the block. */
const STACK_ANSWER_MS = 1_000;
/** After this the block may have been replaced where we could not see it. */
const REMEMBERED_MS = 120_000;
/** Offsets by the `direction` of a placement. */
const FACES = [
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
  [-1, 0, 0],
  [1, 0, 0],
] as const;
/** Statuses of `block_dig` that drop or swap what is held. */
const HAND_CHANGES = new Set<unknown>([3, 4, 6]);

const key = ({ x, y, z }: Vec3) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
const triesByBot = new WeakMap<Bot, Map<string, Try>>();

type Packet = { location?: Vec3; direction?: number; status?: unknown };
type Client = { write?: (name: string, packet?: unknown) => unknown };

/**
 * Which placements were really ours. A block that appears where we wanted one can be someone else's: only our own
 * stack, one item shorter in answer to our request, shows who placed it. Undefined for a bot that cannot tell.
 */
function triesOf(bot: Bot): Map<string, Try> | undefined {
  const known = triesByBot.get(bot);
  if (known) return known;
  const client = (bot as unknown as { _client?: Client })._client;
  const inventory = bot.inventory as unknown as {
    on?: (event: string, listener: (slot: number, before: Stack, after: Stack) => void) => void;
  };
  if (typeof bot.on !== "function" || !client?.write || !inventory.on) return undefined;
  const tries = new Map<string, Try>();
  triesByBot.set(bot, tries);

  const write = client.write.bind(client);
  client.write = (name, packet) => {
    const { location, direction, status } = (packet ?? {}) as Packet;
    let target: string | undefined;
    if (name === "block_place" && location) {
      const [x, y, z] = FACES[direction ?? 0] ?? FACES[0];
      target = key({ x: location.x + x, y: location.y + y, z: location.z + z });
    }
    if (
      target !== undefined ||
      name === "use_item" ||
      name === "window_click" ||
      (name === "block_dig" && HAND_CHANGES.has(status))
    )
      for (const [cell, entry] of tries) {
        if (cell !== target) entry.closed = true;
        else if (!entry.closed) entry.slot = 36 + bot.quickBarSlot;
      }
    return write(name, packet);
  };
  inventory.on("updateSlot", (slot, before, after) => {
    for (const entry of tries.values()) {
      if (entry.closed || entry.slot !== slot || before?.name !== entry.name) continue;
      const left = after ? (after.name === entry.name ? after.count : undefined) : 0;
      if (left === before.count - 1) entry.paid = entry.closed = true;
    }
  });
  bot.on("blockUpdate", (_before, after) => {
    const entry = after && tries.get(key(after.position));
    if (!entry) return;
    if (after.name === entry.name) entry.seen = true;
    else if (entry.seen) tries.delete(key(after.position));
  });
  // Everything carried is gone then, which looks the same as a stack used up.
  bot.on("death", () => tries.clear());
  return tries;
}

/** Call right before asking the server to place `name` at `cell`. */
export function watchPlacement(bot: Bot, cell: Vec3, name: string): void {
  const tries = triesOf(bot);
  if (!tries) return;
  for (const [other, { at }] of tries) if (Date.now() - at > REMEMBERED_MS) tries.delete(other);
  const earlier = tries.get(key(cell));
  // The answer to an earlier try for the same block here is as good as one to this.
  if (earlier?.name === name && !earlier.closed) {
    earlier.at = Date.now();
    return;
  }
  tries.set(key(cell), { name, at: Date.now(), closed: false, paid: false, seen: false });
}

/**
 * Whether the block standing at `cell` is one we placed and have not yet recorded. True only once: whoever asks
 * records it. Undefined when this bot cannot tell.
 */
export async function claimPlaced(
  bot: Bot,
  cell: Vec3,
  name: string,
): Promise<boolean | undefined> {
  const tries = triesOf(bot);
  if (!tries) return undefined;
  const entry = tries.get(key(cell));
  if (!entry || entry.name !== name || Date.now() - entry.at > REMEMBERED_MS) return false;
  const limit = Date.now() + STACK_ANSWER_MS;
  while (!entry.paid && !entry.closed && entry.slot !== undefined && Date.now() < limit)
    await new Promise((resolve) => setTimeout(resolve, 25));
  // It can have been broken, or the citizen can have died, while we waited.
  if (!entry.paid || tries.get(key(cell)) !== entry) return false;
  tries.delete(key(cell));
  return true;
}

/** Cells of earlier tries for `name` that nobody has recorded yet. */
export function unrecordedPlacements(bot: Bot, name: string): Vec3[] {
  return [...(triesByBot.get(bot) ?? [])]
    .filter(([, entry]) => entry.name === name)
    .map(([cell]) => {
      const [x, y, z] = cell.split(",").map(Number);
      return { x: x!, y: y!, z: z! };
    });
}
