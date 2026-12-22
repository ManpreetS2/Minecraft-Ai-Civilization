import type { Bot } from "mineflayer";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import type { EventBus } from "@civ/shared";
import type { ItemReservationBook } from "./inventory-reservations.js";

export type SkillContext = {
  body: MinecraftBody;
  bot: Bot;
  signal?: AbortSignal;
  events?: EventBus;
  citizenId?: string;
  timeoutMs?: number;
  authorizeCraftingTable?: (position: { x: number; y: number; z: number }) => boolean;
  authorizeContainer?: (position: { x: number; y: number; z: number }) => boolean;
  authorizeBed?: (position: { x: number; y: number; z: number }) => boolean;
  authorizeFarmCell?: (soil: { x: number; y: number; z: number }) => boolean;
  authorizeGatherBlock?: (position: { x: number; y: number; z: number }) => boolean;
  /** Told only of a block this body itself placed and then observed, never of one found standing. */
  onBlockPlaced?: (name: string, position: { x: number; y: number; z: number }) => void;
  authorizePlacement?: (position: { x: number; y: number; z: number }) => boolean;
  authorizeFishingSite?: (stand: { x: number; y: number; z: number }) => boolean;
  skipBlock?: (position: { x: number; y: number; z: number }) => boolean;
  reservations?: ItemReservationBook;
};

export function contextBot(ctx: SkillContext): Bot {
  return ctx.bot;
}
