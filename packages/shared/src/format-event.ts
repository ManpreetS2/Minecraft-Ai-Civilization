import type { SimEvent } from "./events.js";
import { translateError } from "./error-copy.js";
import {
  citizenDisplayName,
  failedTask,
  formatLocalTime,
  friendlyGoal,
  friendlyItem,
  friendlyNeed,
  friendlyTask,
  relationshipPercent,
  sentenceFromType,
} from "./friendly-names.js";
export {
  citizenDisplayName,
  failedTask,
  formatLocalTime,
  friendlyGoal,
  friendlyTask,
  relationshipPercent,
} from "./friendly-names.js";

export type PresentedEventKind = "success" | "warning" | "failure" | "social" | "info" | "human";
export type EventImportance = "MAJOR" | "NORMAL" | "DEBUG";

export type PresentableEvent = {
  type: string;
  timestamp: string;
  citizenId?: string;
  payload?: Record<string, unknown>;
};

export type PresentedEvent = {
  headline: string;
  subtext?: string;
  kind: PresentedEventKind;
  icon: string;
  importance: EventImportance;
  timeLabel: string;
  citizenName?: string;
  count?: number;
  technical: {
    type: string;
    citizenId?: string;
    timestamp: string;
    payload: Record<string, unknown>;
    ids?: string[];
  };
};

function decisionKindLabel(payload: Record<string, unknown>): string | undefined {
  const kind = payload.decisionKind;
  if (kind === "test_control") return "TEST_CONTROL (not a citizen decision)";
  if (kind === "physical_result") return "Physical action result";
  if (kind === "planner_intent") return "Planner intent";
  return undefined;
}

function withDecisionKind(
  extra: string | undefined,
  payload: Record<string, unknown>,
): string | undefined {
  const label = decisionKindLabel(payload);
  const skill =
    typeof payload.skillStatus === "string" ? `Skill ${payload.skillStatus}` : undefined;
  const parts = [label, extra, skill].filter(Boolean);
  return parts.length ? parts.join(". ") : undefined;
}

export function presentEvent(
  event: PresentableEvent,
  names: Record<string, string> = {},
): PresentedEvent {
  const name = citizenDisplayName(event.citizenId, names);
  const payload = event.payload ?? {};
  const timeLabel = formatLocalTime(event.timestamp);
  const technical = {
    type: event.type,
    citizenId: event.citizenId,
    timestamp: event.timestamp,
    payload,
  };
  const type = String(event.type);
  const task = friendlyTask(payload.task);
  const reason = typeof payload.reason === "string" ? payload.reason : undefined;
  const error = typeof payload.error === "string" ? payload.error : undefined;
  const other = otherName(payload, names);
  const translated = error ? translateError(error, payload.task ?? payload.action) : undefined;
  const importance = eventImportance(type, payload);
  const icon = eventIcon(type, importance);
  const base = { timeLabel, citizenName: name, technical, importance, icon };

  switch (type) {
    case "TaskStarted": {
      const taskName = String(payload.task ?? "");
      if (taskName === "mine_stone") {
        return {
          ...base,
          headline: `${name} is mining stone.`,
          subtext: reason ? `Reason: ${humanReason(reason)}` : undefined,
          kind: "info",
        };
      }
      if (taskName === "obtain_item") {
        return {
          ...base,
          headline: `${name} is obtaining ${friendlyItem(payload.item ?? payload.goal)}.`,
          subtext: reason ? `Reason: ${humanReason(reason)}` : undefined,
          kind: "info",
        };
      }
      return {
        ...base,
        headline: `${name} started ${task}.`,
        subtext: withDecisionKind(reason ? `Reason: ${humanReason(reason)}` : undefined, payload),
        kind: "info",
      };
    }
    case "TaskCompleted":
      return {
        ...base,
        headline: `${name} finished ${task}.`,
        subtext: withDecisionKind(undefined, payload),
        kind: "success",
      };
    case "TaskFailed":
      if (payload.skillStatus === "INTERRUPTED") {
        return {
          ...base,
          headline: `${name} stopped ${task} without finishing.`,
          subtext: withDecisionKind(translated?.subtext ?? reason, payload),
          kind: "warning",
        };
      }
      return {
        ...base,
        headline: translated?.headline
          ? `${name} ${translated.headline}.`
          : `${name} couldn't ${failedTask(payload.task)}.`,
        subtext: withDecisionKind(translated?.subtext, payload) ?? translated?.subtext,
        kind: "failure",
      };
    case "CitizenConnected":
      return { ...base, headline: `${name} entered the world.`, kind: "success" };
    case "CitizenSpawned":
      return { ...base, headline: `${name} spawned in the world.`, kind: "success" };
    case "CitizenDisconnected": {
      const timeout = /timeout|keepalive|timed out/i.test(String(payload.reason ?? error ?? ""));
      return {
        ...base,
        headline: timeout
          ? `${name} lost connection to the Minecraft server.`
          : `${name} disconnected.`,
        subtext: timeout ? "Trying to reconnect..." : reason,
        kind: "warning",
      };
    }
    case "CitizenKicked":
      return {
        ...base,
        headline: `${name} was kicked from the world.`,
        subtext: reason,
        kind: "warning",
      };
    case "CitizenDied":
    case "CitizenBodyDied": {
      const permanent =
        payload.permanent === true || payload.permadeath === true || payload.terminal === true;
      return {
        ...base,
        headline: permanent ? `${name} died permanently.` : `${name} died.`,
        subtext: formatPosition(payload.position),
        kind: "failure",
      };
    }
    case "CitizenInjured":
      return { ...base, headline: `${name} was hurt.`, kind: "warning" };
    case "CitizenRespawned":
      return {
        ...base,
        headline: `${name} respawned and returned to the simulation.`,
        kind: "warning",
      };
    case "BodyReflex": {
      const danger = payload.danger === "fire" ? "fire" : "lava";
      return {
        ...base,
        headline:
          payload.result === "no safe way"
            ? `${name} found no safe way from ${danger}.`
            : `${name} moved away from ${danger} by reflex.`,
        subtext: formatPosition(payload.from),
        kind: "warning",
      };
    }
    case "ConstructionStarted":
      return { ...base, headline: "Construction of the starter shelter began.", kind: "info" };
    case "ConstructionProgress": {
      const placed = Number(payload.placed ?? payload.placedBlocks ?? 0);
      const total = Number(payload.total ?? payload.totalBlocks ?? 0);
      return {
        ...base,
        headline: `Starter shelter: ${placed} / ${total} blocks complete.`,
        kind: "info",
      };
    }
    case "ConstructionCompleted":
      return { ...base, headline: "The first shelter was completed.", kind: "success" };
    case "SettlementProjectCreated":
      return {
        ...base,
        headline: "The settlement started planning its first shelter.",
        kind: "info",
      };
    case "ConversationOccurred":
      return {
        ...base,
        headline: other ? `${name} spoke with ${other}.` : `${name} spoke.`,
        subtext: typeof payload.message === "string" ? payload.message : undefined,
        kind: "social",
      };
    case "RelationshipChanged":
      return {
        ...base,
        headline: other
          ? `${name}'s relationship with ${other} changed.`
          : `${name}'s relationship changed.`,
        subtext: relationshipSubtext(payload),
        kind: "social",
      };
    case "LLMDecisionMade":
      return {
        ...base,
        headline: `${name} reconsidered what to do.`,
        subtext: [
          payload.goal ? `Goal: ${friendlyGoal(payload.goal)}` : undefined,
          reason ? `Reason: ${humanReason(reason)}` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
        kind: "info",
      };
    case "LLMSkipped":
      return {
        ...base,
        headline: `${name} could not get a high-level decision.`,
        subtext: error,
        kind: "warning",
      };
    case "ErrorOccurred": {
      const lost = translateError(error ?? reason ?? "", payload.task);
      return {
        ...base,
        headline: lost.headline
          ? `${name} ${lost.headline}.`
          : `Something went wrong while controlling ${name}.`,
        subtext: lost.subtext,
        kind: "failure",
      };
    }
    case "ItemCrafted":
    case "CraftingCompleted":
      return {
        ...base,
        headline: `${name} crafted ${friendlyItem(payload.item ?? payload.name)}.`,
        kind: "success",
      };
    case "CraftingFailed": {
      const missing = payload.missing ?? payload.need;
      return {
        ...base,
        headline: `${name} couldn't craft ${friendlyItem(payload.item ?? payload.name)}.`,
        subtext:
          typeof missing === "string" ? `Missing ${friendlyItem(missing)}.` : translated?.subtext,
        kind: "failure",
      };
    }
    case "ResourceCollected": {
      const count = Number(payload.count ?? 1);
      const item = String(payload.name ?? payload.item ?? "a resource");
      return {
        ...base,
        headline: `${name} collected ${count} ${friendlyItem(item, count)}.`,
        kind: "success",
        count,
      };
    }
    case "FunctionalBlockPlacedWithoutPurpose":
      return {
        ...base,
        headline: "A functional block was blocked because it had no valid purpose.",
        subtext:
          typeof payload.reason === "string"
            ? payload.reason
            : "This is a mechanics bug, not something a citizen learned.",
        kind: "warning",
        citizenName: undefined,
      };
    case "ObstacleRemovalStarted":
      return {
        ...base,
        headline: `${name} is clearing an obstacle.`,
        subtext: typeof payload.block === "string" ? friendlyItem(payload.block) : undefined,
        kind: "warning",
      };
    case "ObstacleRemoved":
      return {
        ...base,
        headline: `${name} cleared an obstacle.`,
        kind: "info",
      };
    case "ItemDeposited": {
      const count = Number(payload.count ?? 1);
      return {
        ...base,
        headline: `${name} stored ${count} ${friendlyItem(payload.item ?? payload.name, count)} in the shared chest.`,
        kind: "success",
        count,
      };
    }
    case "ItemWithdrawn": {
      const count = Number(payload.count ?? 1);
      return {
        ...base,
        headline: `${name} took ${count} ${friendlyItem(payload.item ?? payload.name, count)} from the shared chest.`,
        kind: "info",
        count,
      };
    }
    case "ItemDropped": {
      const count = Number(payload.count ?? 1);
      const purpose = typeof payload.purpose === "string" ? payload.purpose : "DISCARD";
      return {
        ...base,
        headline: `${name} dropped ${count} ${friendlyItem(payload.item ?? payload.name, count)} (${purpose}).`,
        subtext: "This is a physical drop, not a completed gift.",
        kind: "info",
        count,
      };
    }
    case "ItemPickedUp": {
      const count = Number(payload.collected ?? payload.count ?? 1);
      return {
        ...base,
        headline: `${name} picked up ${count} ${friendlyItem(payload.item ?? payload.name, count)}.`,
        kind: "info",
        count,
      };
    }
    case "ResourceTransferred": {
      const count = Number(payload.count ?? 1);
      const item = friendlyItem(payload.item ?? payload.name, count);
      const receiver = citizenDisplayName(
        String(payload.to ?? payload.receiver ?? payload.other ?? ""),
        names,
      );
      return {
        ...base,
        headline: `${count} ${item} moved from ${name} to ${receiver}.`,
        subtext: "Verified physical inventory delta. Not a social gift.",
        kind: "info",
        count,
      };
    }
    case "ItemTransferred":
    case "ItemTransferCompleted": {
      const count = Number(payload.count ?? 1);
      const item = friendlyItem(payload.item ?? payload.name, count);
      const receiver = citizenDisplayName(
        String(payload.receiver ?? payload.other ?? payload.otherId ?? ""),
        names,
      );
      return {
        ...base,
        headline: `${name} gave ${receiver} ${count === 1 ? item : `${count} ${item}`}.`,
        kind: "social",
      };
    }
    case "SimulationStarted":
      return { ...base, headline: "The simulation started.", kind: "info", citizenName: undefined };
    case "SimulationStopped":
      return {
        ...base,
        headline: "The simulation stopped.",
        kind: "warning",
        citizenName: undefined,
      };
    case "PaperServerReady":
      return {
        ...base,
        headline: "The Minecraft server is ready.",
        kind: "success",
        citizenName: undefined,
      };
    case "SettlementNeedDetected":
      return {
        ...base,
        headline: `The settlement needs ${friendlyNeed(payload.need ?? payload.needs)}.`,
        kind: "warning",
        citizenName: undefined,
      };
    case "MemoryCreated":
      return {
        ...base,
        headline: `${name} remembers: ${typeof payload.content === "string" ? payload.content : "something that happened."}`,
        kind: "info",
      };
    case "LessonCreated":
      return {
        ...base,
        headline: `${name} learned: ${String(payload.lesson ?? payload.content ?? "a new lesson")}`,
        kind: "info",
      };
    case "SystemIncident":
      return {
        ...base,
        headline: String(payload.summary ?? payload.error ?? "A system incident occurred."),
        subtext: "This is a runtime issue, not something a citizen learned.",
        kind: "warning",
        citizenName: undefined,
      };
    case "HumanDirectiveIssued":
      return {
        ...base,
        headline: `You told ${payload.everyone ? "everyone" : name} to ${friendlyGoal(payload.intent ?? payload.goal)}.`,
        subtext: typeof payload.rawText === "string" ? `“${payload.rawText}”` : undefined,
        kind: "human",
      };
    case "HumanDirectiveCancelled":
      return { ...base, headline: "You cancelled a human directive.", kind: "human" };
    case "HumanDirectiveCompleted":
      return { ...base, headline: `${name} finished the requested work.`, kind: "success" };
    case "HumanDirectiveFailed":
      return {
        ...base,
        headline: `${name} couldn't finish the requested work.`,
        subtext: reason ?? translated?.subtext,
        kind: "failure",
      };
    case "HumanDirectiveRejected":
      return {
        ...base,
        headline: "That instruction was rejected.",
        subtext: reason,
        kind: "warning",
      };
    case "WorkstationCreated":
      return {
        ...base,
        headline: `${friendlyItem(payload.item ?? payload.name ?? "chest")} was placed for the settlement.`,
        kind: "success",
      };
    case "ActionFailed":
      return {
        ...base,
        headline:
          payload.skillStatus === "INTERRUPTED"
            ? `${name} stopped ${friendlyTask(payload.action ?? payload.task)} without finishing.`
            : `${name} failed while ${friendlyTask(payload.action ?? payload.task)}.`,
        subtext: withDecisionKind(translated?.subtext, payload) ?? translated?.subtext,
        kind: payload.skillStatus === "INTERRUPTED" ? "warning" : "failure",
      };
    case "ActionStarted":
    case "ActionCompleted":
      return {
        ...base,
        headline: `${name} ${type === "ActionStarted" ? "began" : "finished"} ${friendlyTask(payload.action ?? payload.task)}.`,
        subtext: withDecisionKind(undefined, payload),
        kind: type === "ActionCompleted" ? "success" : "info",
      };
    case "ConstructionBlockPlaced":
      return {
        ...base,
        headline: `${name} placed a block on the starter shelter.`,
        kind: "info",
        count: 1,
      };
    case "SettlementProjectBlocked":
      return {
        ...base,
        headline: "The starter shelter is blocked.",
        subtext: typeof payload.reason === "string" ? payload.reason : undefined,
        kind: "warning",
        citizenName: undefined,
      };
    case "SettlementProjectCompleted":
      return {
        ...base,
        headline: "The starter shelter project was verified complete.",
        kind: "success",
        citizenName: undefined,
      };
    case "WorkstationDestroyed":
      return {
        ...base,
        headline: `A known ${String(payload.kind ?? "workstation")} is gone.`,
        kind: "warning",
      };
    case "ResourceReserved":
    case "ResourceReleased":
    case "ConstructionBlockFailed":
      return {
        ...base,
        headline: `${String(event.type)
          .replace(/([A-Z])/g, " $1")
          .trim()}.`,
        kind: event.type === "ConstructionBlockFailed" ? "warning" : "info",
      };
    default: {
      const label = sentenceFromType(type);
      return {
        ...base,
        headline: name && name !== "a citizen" ? `${name}: ${label}.` : `${label}.`,
        kind: "info",
      };
    }
  }
}

export function formatSimEvent(
  event: SimEvent,
  names: Record<string, string> = {},
): PresentedEvent {
  const presented = presentEvent(event, names);
  const error = event.payload?.error;
  if (event.type === "TaskFailed" && typeof error === "string") {
    const match = error.match(/timed out heading to (-?\d+) (-?\d+) (-?\d+)/i);
    if (match)
      presented.subtext = `Movement timed out near X ${match[1]}, Y ${match[2]}, Z ${match[3]}.`;
  }
  return presented;
}

export const NOISY_EVENT_TYPES = new Set([
  "ActionStarted",
  "ActionCompleted",
  "ConstructionBlockPlaced",
  "ResourceReserved",
  "ResourceReleased",
]);

export function eventImportance(
  type: string,
  payload: Record<string, unknown> = {},
): EventImportance {
  if (
    NOISY_EVENT_TYPES.has(type) ||
    /Claim|Reserv|BlockPlaced|Scheduler|RouteRecalc|ActionStarted|ActionCompleted/i.test(type)
  ) {
    return "DEBUG";
  }
  if (
    /Died|Respawned|Disconnected|ErrorOccurred|ConstructionCompleted|HumanDirective|ItemCrafted|CraftingCompleted|ItemTransfer|SimulationStarted|PaperServerReady|SystemIncident|WorkstationCreated|FunctionalBlockPlacedWithoutPurpose/i.test(
      type,
    )
  ) {
    return "MAJOR";
  }
  if (payload.permanent === true || payload.permadeath === true) return "MAJOR";
  return "NORMAL";
}

export function eventIcon(type: string, importance: EventImportance): string {
  if (type.startsWith("HumanDirective")) return "🎮";
  if (/Craft/.test(type) || type === "ItemCrafted") return "🧰";
  if (/Deposit|Withdraw|Chest|Storage|Workstation/.test(type)) return "📦";
  if (/Construction|Shelter|Project/.test(type)) return "🏠";
  if (/Conversation|Relationship|Transfer/.test(type)) return "💬";
  if (/LLM|Lesson|Memory/.test(type)) return "🧠";
  if (/Died|Failed|Error/.test(type)) return "⚠";
  if (/Respawn|Connected|Spawned/.test(type)) return "👤";
  if (importance === "MAJOR") return "★";
  return "•";
}

export function filterPresentedEvents(
  events: PresentedEvent[],
  showDebug = false,
): PresentedEvent[] {
  return events.filter((event) => showDebug || event.importance !== "DEBUG");
}

export function aggregatePresentedEvents(events: PresentedEvent[]): PresentedEvent[] {
  const out: PresentedEvent[] = [];
  for (const event of events) {
    const prev = out.at(-1);
    if (prev && canMerge(prev, event)) {
      const added = event.count ?? 1;
      const count = (prev.count ?? 1) + added;
      prev.count = count;
      prev.technical.ids = [
        ...(prev.technical.ids ?? [prev.technical.timestamp]),
        event.technical.timestamp,
      ];
      if (isCollectType(prev.technical.type)) {
        const item =
          prev.technical.payload.name ??
          prev.technical.payload.item ??
          event.technical.payload.name;
        prev.headline = `${prev.citizenName ?? "A citizen"} collected ${count} ${friendlyItem(item, count)}.`;
      } else if (isBuildType(prev.technical.type)) {
        prev.headline = `${prev.citizenName ?? "A citizen"} added ${count} blocks to the starter shelter.`;
        prev.subtext = event.headline;
      }
      continue;
    }
    out.push({
      ...event,
      technical: { ...event.technical, payload: { ...event.technical.payload } },
    });
  }
  return out;
}

function canMerge(a: PresentedEvent, b: PresentedEvent): boolean {
  if (a.citizenName !== b.citizenName) return false;
  if (isCollectType(a.technical.type) && isCollectType(b.technical.type)) {
    return itemKey(a) === itemKey(b);
  }
  return isBuildType(a.technical.type) && isBuildType(b.technical.type);
}

function isCollectType(type: string): boolean {
  return type === "ResourceCollected";
}

function isBuildType(type: string): boolean {
  return type === "ConstructionProgress" || type === "ConstructionBlockPlaced";
}

function itemKey(event: PresentedEvent): string {
  return String(event.technical.payload.name ?? event.technical.payload.item ?? "");
}

function otherName(
  payload: Record<string, unknown>,
  names: Record<string, string>,
): string | undefined {
  const raw = payload.other ?? payload.otherId ?? payload.receiver;
  return typeof raw === "string" ? citizenDisplayName(raw, names) : undefined;
}

function humanReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return reason;
  const lower = trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
  return lower.endsWith(".") ? lower : `${lower}.`;
}

function formatPosition(position: unknown): string | undefined {
  if (!position || typeof position !== "object") return undefined;
  const pos = position as { x?: number; y?: number; z?: number };
  if (typeof pos.x !== "number" || typeof pos.y !== "number" || typeof pos.z !== "number")
    return undefined;
  return `At X ${pos.x.toFixed(0)}, Y ${pos.y.toFixed(0)}, Z ${pos.z.toFixed(0)}.`;
}

function relationshipSubtext(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof payload.trigger === "string")
    parts.push(`Because: ${payload.trigger.replaceAll("_", " ")}`);
  if (typeof payload.reason === "string") parts.push(payload.reason);
  for (const key of ["trust", "affection", "respect", "resentment", "familiarity"] as const) {
    if (typeof payload[key] === "number") {
      parts.push(
        `${key.charAt(0).toUpperCase()}${key.slice(1)} ${relationshipPercent(payload[key])}%`,
      );
    }
  }
  return parts.join(" · ");
}
