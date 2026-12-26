import type { Bot } from "mineflayer";

type VelocityPacket = { entityId: number; velocity: { x: number; y: number; z: number } };
type PatchableBot = Bot & { __civVelocityPatched?: boolean };
type Packets = { on(name: "entity_velocity", told: (packet: VelocityPacket) => void): unknown };

/**
 * Since 1.21.9 the server sends an entity's velocity in blocks per tick. Mineflayer 4.39 still divides it by 8000, the
 * unit of older versions, so a hit does not move the body at all. This sets the velocity the server sent, right after
 * Mineflayer's own listener. It changes nothing once Mineflayer reads the packet correctly.
 */
export function patchMineflayerVelocity(bot: Bot): void {
  const target = bot as PatchableBot;
  if (target.__civVelocityPatched || !target._client?.on) return;
  if (!target.supportFeature?.("entityVelocityIsLpVec3" as never)) return;
  target.__civVelocityPatched = true;
  (target._client as unknown as Packets).on("entity_velocity", ({ entityId, velocity }) => {
    target.entities[entityId]?.velocity.set(velocity.x, velocity.y, velocity.z);
  });
}
