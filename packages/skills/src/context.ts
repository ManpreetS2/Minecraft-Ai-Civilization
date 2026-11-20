import type { Bot } from "mineflayer";
import type { MinecraftBody } from "@civ/minecraft-adapter";
import type { EventBus } from "@civ/shared";
import type { ItemReservationBook } from "./inventory-reservations.js";

export type SkillContext = {
  body: MinecraftBody & {
    /** Trusted body capability. Collect only independently attributed drops from this attack. */
    collectHuntDrop?: (request: {
      preyId: number;
      item: string;
      previousEntityIds: ReadonlySet<number>;
      isActionCurrent: () => boolean;
      signal?: AbortSignal;
    }) => Promise<number>;
  };
  bot: Bot;
  signal?: AbortSignal;
  /** Executor generation ownership; observations may outlive this permission. */
  isActionCurrent?: () => boolean;
  events?: EventBus;
  /** Authorized caller context for physical chest observations; never inferred from a model. */
  storageAccess?: "personal" | "household" | "communal";
  citizenId?: string;
  /** Trusted runtime correlation, never copied from a model plan. */
  runId?: string;
  actionId?: string;
  /** Trusted registry binding supplied by the manager, never model metadata. */
  decisionBinding?: { runId: string; citizenId: string; correlationId: string; sessionId: string;
    provider: string; model: string | null; family: "gpt" | "claude" | null };
  /** Trusted executor write-ahead hook. Throws before send if durability fails. */
  onTransferIssued?: (intent: { transferId: string; direction: "deposit" | "withdraw"; item: string;
    citizenBefore: number; containerBefore: number; position: {x:number;y:number;z:number}; access: "personal" | "household" | "communal" | null }) => void;
  timeoutMs?: number;
  skipBlock?: (position: { x: number; y: number; z: number }) => boolean;
  reservations?: ItemReservationBook;
};

export function contextBot(ctx: SkillContext): Bot {
  return ctx.bot;
}
