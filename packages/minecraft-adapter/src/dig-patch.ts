import type { Bot } from "mineflayer";

type WorldBlock = { type?: number; stateId?: number; name?: string } | null;
type PatchableBot = Bot & {
  __civDiggingPatched?: boolean;
  _updateBlockState?: (position: unknown, stateId: number) => void;
};
type Events = {
  on(event: string, listener: (...args: never[]) => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
};

/** Longest wait for any answer from the server after a dig was finished. */
const ANSWER_WAIT_MS = 5_000;
/** A server that counted fewer ticks than we did finishes the dig itself, shortly after. */
const LATE_BREAK_MIN_MS = 1_500;
const LATE_BREAK_MAX_MS = 6_000;
/** The break effect. The server sends it to everyone near except the player who broke the block. */
const BREAK_EFFECT = 2001;

/** Whose work it was that the block went, when it was not (or not surely) this bot's own dig. */
export type BrokenBy = "other" | "unknown";

/**
 * Mineflayer 4.39 shows a block as broken when its own timer ends, and dig() resolves on that, before
 * the server has answered. A server that refuses often says so only by acknowledging the dig without
 * a block change; the vanilla client then puts the block back, Mineflayer never does.
 *
 * After this patch dig() resolves once the server has changed the block, and otherwise puts back what
 * the server last showed and rejects. It resolves to a `BrokenBy` when the block did not go by this dig:
 * "other" when the server showed this bot the break effect, "unknown" when the block went before the
 * dig was finished and nothing tells why.
 */
export function patchMineflayerDigging(bot: Bot): void {
  const target = bot as PatchableBot;
  // The plugins load after createBot() returns: only a bot that can already dig counts as patched.
  if (target.__civDiggingPatched || typeof target.dig !== "function" || !target._client?.on) return;
  target.__civDiggingPatched = true;
  const client = target._client as unknown as Events;
  const events = target as unknown as Events;
  const dig = target.dig.bind(bot) as (...args: unknown[]) => Promise<void>;

  const confirmedDig = async (...args: unknown[]): Promise<BrokenBy | void> => {
    const block = args[0] as {
      position: { x: number; y: number; z: number };
      name: string;
      stateId?: number;
    };
    if (!block?.position) return dig(...args);
    const started = Date.now();
    const event = `blockUpdate:${String(block.position)}`;
    let predicted = false;
    let broken = false;
    let acknowledged = false;
    let lost = false;
    let others = false;
    let current = block.stateId;
    let wake: () => void = () => undefined;
    const onUpdate = (_old: WorldBlock, next: WorldBlock) => {
      if (!next) return;
      // Mineflayer clears targetDigBlock just before it applies its own guess.
      if (!predicted && !target.targetDigBlock && next.type === 0) {
        predicted = true;
        broken = false;
        return;
      }
      current = next.stateId;
      broken = next.type === 0 || next.name !== block.name;
      wake();
    };
    const onAcknowledged = () => {
      if (!predicted) return;
      acknowledged = true;
      wake();
    };
    const onEffect = (packet: { effectId: number; location: typeof block.position }) => {
      const { x, y, z } = packet.location;
      const at = block.position;
      if (packet.effectId === BREAK_EFFECT && x === at.x && y === at.y && z === at.z) others = true;
    };
    const onLost = () => {
      lost = true;
      wake();
    };
    const until = async (done: () => boolean, ms: number) => {
      const deadline = Date.now() + ms;
      while (!lost && !done() && Date.now() < deadline)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, deadline - Date.now());
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
    };
    events.on(event, onUpdate);
    events.on("end", onLost);
    client.on("acknowledge_player_digging", onAcknowledged);
    client.on("world_event", onEffect);
    try {
      await dig(...args);
      // The server's own block change ended the dig, before it was told that the dig was finished.
      if (!predicted) return others ? "other" : "unknown";
      const spent = Date.now() - started;
      await until(() => broken || acknowledged || current !== block.stateId, ANSWER_WAIT_MS);
      if (!broken)
        await until(() => broken, Math.min(LATE_BREAK_MAX_MS, Math.max(LATE_BREAK_MIN_MS, spent)));
      if (broken) return others ? "other" : undefined;
      if (lost) throw new Error(`Connection lost while breaking the ${block.name}`);
      if (current !== undefined) target._updateBlockState?.(block.position, current);
      throw new Error(
        acknowledged
          ? `The server did not break the ${block.name}`
          : `The server did not answer the dig of the ${block.name}`,
      );
    } finally {
      events.removeListener(event, onUpdate);
      events.removeListener("end", onLost);
      client.removeListener("acknowledge_player_digging", onAcknowledged);
      client.removeListener("world_event", onEffect);
    }
  };
  target.dig = confirmedDig as unknown as Bot["dig"];
}
