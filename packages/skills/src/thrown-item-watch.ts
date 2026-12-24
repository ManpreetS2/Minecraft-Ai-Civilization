/**
 * Follows the exact item entities a citizen throws, from its hand to whoever takes them, using only what the
 * server shows everyone nearby: item spawns, their stacks, pickups and removals. Anything it cannot tell apart
 * counts as unconfirmed, never as received.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "@civ/shared";

/** The server spawns a thrown item 0.3 below the thrower's eyes. */
const HAND_HEIGHT = 1.32;
const HAND_REACH = 1;
/** A fully picked up item is removed in the same server tick. One that stays longer was only partly taken. */
const REMOVAL_MS = 500;

type Seen = {
  id: number;
  name?: string;
  position?: Vec3;
  getDroppedItem?: () => { name?: string; count?: number } | null;
};

export type ThrownItemOutcome = {
  /** How many the recipient was seen to take completely. */
  received: number;
  /** Every thrown item was followed to the recipient, and nothing else could explain it. */
  confirmed: boolean;
  /** Somebody other than the recipient was seen to take some. */
  takenByOther: boolean;
};

function stackOf(entity: Seen): { name: string; count: number } | undefined {
  try {
    const stack = entity.getDroppedItem?.();
    return stack?.name && stack.count ? { name: stack.name, count: stack.count } : undefined;
  } catch {
    return undefined; // Its contents have not arrived yet.
  }
}

/** Start before throwing. `settle` waits for the outcome; `stop` must always be called. */
export function watchThrownItem(bot: Bot, item: string, count: number, recipientId: number) {
  const fresh = new Set<number>();
  const own = new Map<number, { count: number; collector?: number; collectedAt?: number }>();
  const ownIds = new Set<number>();
  // Another stack of the same item could merge with a thrown one and make the count meaningless.
  let othersPresent = Object.values(bot.entities).some(
    (entity) => stackOf(entity as unknown as Seen)?.name === item,
  );
  let thrown = 0;
  let received = 0;
  let takenByOther = false;
  let unclear = false;
  let finish = () => {};
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const lose = () => {
    unclear = true;
    finish();
  };

  const onSpawn = (entity: Seen) => {
    const from = bot.entity?.position;
    const at = entity.position;
    if (!from || !at) return;
    if (Math.hypot(at.x - from.x, at.y - from.y - HAND_HEIGHT, at.z - from.z) <= HAND_REACH)
      fresh.add(entity.id);
  };
  const onStack = (entity: Seen) => {
    const stack = stackOf(entity);
    const known = own.get(entity.id);
    if (known) {
      if (stack?.name !== item || stack.count < known.count) return lose();
      if (stack.count === known.count) return;
      // Thrown pieces merge with each other. That is only certain when no other stack was around.
      if (othersPresent || known.collector !== undefined) return lose();
      known.count = stack.count;
      return;
    }
    if (stack?.name !== item || ownIds.has(entity.id)) return;
    if (!fresh.has(entity.id)) {
      othersPresent = true;
      return;
    }
    own.set(entity.id, { count: stack.count });
    ownIds.add(entity.id);
    thrown += stack.count;
    if (thrown > count) lose();
  };
  const onCollect = (collector: Seen, drop: Seen) => {
    const known = own.get(drop.id);
    if (!known) return;
    if (collector.id !== recipientId) takenByOther = true;
    if (known.collector !== undefined && known.collector !== collector.id) return lose();
    known.collector = collector.id;
    known.collectedAt = Date.now();
  };
  const onGone = (entity: Seen) => {
    fresh.delete(entity.id);
    const known = own.get(entity.id);
    if (!known) return;
    own.delete(entity.id);
    if (known.collector === recipientId && Date.now() - known.collectedAt! <= REMOVAL_MS)
      received += known.count;
    if (own.size === 0 && thrown === count) finish();
  };

  const listeners = [
    ["entitySpawn", onSpawn],
    ["itemDrop", onStack],
    ["playerCollect", onCollect],
    ["entityGone", onGone],
    // After any of these the entities can no longer be followed.
    ["end", lose],
    ["death", lose],
    ["respawn", lose],
  ] as const;
  const emitter = bot as unknown as {
    on(name: string, listener: unknown): void;
    removeListener(name: string, listener: unknown): void;
  };
  for (const [name, listener] of listeners) emitter.on(name, listener);

  return {
    async settle(timeoutMs: number, signal?: AbortSignal): Promise<ThrownItemOutcome> {
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener("abort", finish, { once: true });
      if (signal?.aborted) finish();
      await finished;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      return {
        received,
        confirmed: !unclear && own.size === 0 && thrown === count && received === count,
        takenByOther,
      };
    },
    stop() {
      for (const [name, listener] of listeners) emitter.removeListener(name, listener);
    },
  };
}
