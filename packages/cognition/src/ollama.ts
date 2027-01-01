import { redactError, sanitizePromptText } from "@civ/shared";
import type { CloudDecisionLedger } from "./decision-record.js";
import type { CognitionPrompt, CognitionProvider, HighLevelDecision } from "./schema.js";
import { formatOwnPlaces, formatSurroundings } from "./surroundings.js";
import { extractJson, validateDecision } from "./schema.js";

export class OllamaProvider implements CognitionProvider {
  readonly name = "ollama";

  constructor(
    private readonly host: string,
    private readonly model: string,
    /** Observer record of each call. Ollama is local, so there is never a price. */
    private readonly ledger?: CloudDecisionLedger,
  ) {}

  async decide(prompt: CognitionPrompt, timeoutMs = 45_000): Promise<HighLevelDecision> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    let ok = false;
    const id = crypto.randomUUID();
    const system =
      'You are a high-level advisor for one Minecraft citizen. Reply with JSON only: {"goal","priority","reason"}. Do not include hidden chain-of-thought. Reason must be one short sentence.';
    const user = formatPrompt(prompt);
    try {
      this.ledger?.sending({ id, citizenName: prompt.citizenName, system, user });
      const response = await fetch(`${this.host.replace(/\/$/, "")}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          format: "json",
          think: false,
          options: { temperature: 0.2, num_predict: 96 },
          messages: [
            {
              role: "system",
              content: system,
            },
            {
              role: "user",
              content: user,
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new Error(`Ollama HTTP ${response.status}`);
      }
      const body = (await response.json()) as {
        message?: { content?: string };
        prompt_eval_count?: number;
        eval_count?: number;
      };
      usage = { inputTokens: body.prompt_eval_count, outputTokens: body.eval_count };
      const content = body.message?.content ?? "";
      const decision = validateDecision(extractJson(content));
      ok = true;
      return decision;
    } catch (error) {
      // fetch quotes an address it cannot use, login included. A login may itself hold a "/" or a space.
      throw redactError(error, [this.host.slice(0, this.host.lastIndexOf("@") + 1)]);
    } finally {
      clearTimeout(timer);
      this.ledger?.push({
        id,
        citizenName: prompt.citizenName,
        provider: this.name,
        model: this.model,
        trigger: "routine_deliberation",
        startedAt,
        completedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedMs,
        ...usage,
        ok,
      });
    }
  }
}

/** Room for 5 retrieved memories, 8 persistent facts and a few human suggestions, so one group cannot displace another. */
const MAX_PROMPT_MEMORIES = 16;

/** Keep the existing executor receipt compact; do not expose raw errors, unresolved sites or other private state. */
function formatActionOutcome(outcome: CognitionPrompt["lastChosenActionOutcome"]): string {
  if (!outcome) return "";
  const label = (value: string) => sanitizePromptText(value).slice(0, 80);
  const status = outcome.stopped
    ? `stopped, not finished; reason: ${label(outcome.stopped)}`
    : !outcome.success
      ? "did not complete"
      : outcome.unfinished
        ? "in progress, not finished yet"
        : "completed";
  const code = !outcome.success && outcome.code ? `; code: ${label(outcome.code)}` : "";
  const named = outcome.named && !outcome.success ? ` (${label(outcome.named)})` : "";
  const failures =
    !outcome.success && (outcome.failures ?? 0) > 1
      ? `; failed ${outcome.failures} times in a row`
      : "";
  const collected =
    typeof outcome.collected === "number" &&
    Number.isSafeInteger(outcome.collected) &&
    outcome.collected >= 0
      ? `; reported collected count: ${outcome.collected}`
      : "";
  // Without it one stick read as "craft_tools completed", and the citizen thought it had its tools.
  const made = outcome.success && outcome.made ? `; made: ${label(outcome.made)}` : "";
  return `${label(outcome.task)}${named} / ${label(outcome.action)} — ${status}${code}${failures}${collected}${made}`;
}

const MAX_PROMPT_ITEMS = 12;

/** The first item types held, and how many more there are. */
function formatInventory(inventory: string[]): string {
  const more = inventory.length - MAX_PROMPT_ITEMS;
  return (
    inventory.slice(0, MAX_PROMPT_ITEMS).join(", ") +
    (more > 0 ? ` (and ${more} more item ${more === 1 ? "type" : "types"} not listed)` : "")
  );
}

const MAX_PROMPT_MEMBERS = 12;

/** Who else is in the citizen's own community now, and how many more. Nothing for a citizen in none. */
function formatMembers({ community, communityMembers: names }: CognitionPrompt): string {
  if (!community || community === "none" || !names) return "";
  const more = names.length - MAX_PROMPT_MEMBERS;
  const listed = names
    .slice(0, MAX_PROMPT_MEMBERS)
    .map((name) => sanitizePromptText(name).slice(0, 32));
  return `Other members of your community: ${listed.join(", ") || "none"}${more > 0 ? ` (and ${more} more not listed)` : ""}`;
}

/** Without it a citizen with five blocks standing and the planks for the rest in hand read only of old failures. */
function formatOwnShelter(
  { placed, total, finished, at }: NonNullable<CognitionPrompt["ownShelter"]>,
  closedIn = false,
): string {
  const blocks = Math.round(at.distance);
  const where =
    blocks < 1 ? "right here" : `${blocks} block${blocks === 1 ? "" : "s"} ${at.direction}`;
  return finished
    ? `Your own shelter is finished: ${where}.${closedIn ? "" : " You are not shut in, so mobs can reach you."}`
    : `Your own shelter is not finished: ${where}, ${placed} of ${total} blocks are in place. Mobs can still get in.`;
}

/** With 5 health, 16 hunger and food in hand a citizen went out at night for more food "to prevent starvation". */
function hungerScale({ health, hunger }: CognitionPrompt): string {
  if ((hunger ?? 0) >= 20) return " (full: nothing can be eaten now)";
  const healing =
    health !== undefined && health < 20 && hunger !== undefined && hunger < 18
      ? "; lost health comes back only at 18 or more"
      : "";
  return ` (20 is full, 0 is starving${healing})`;
}

const outOf20 = (value: number | undefined, scale = "") =>
  value === undefined ? "unknown" : `${Math.round(value * 10) / 10} of 20${scale}`;

export function formatPrompt(prompt: CognitionPrompt): string {
  return [
    `Citizen: ${prompt.citizenName}`,
    prompt.sharedObjective ? `Shared objective: ${prompt.sharedObjective}` : "",
    prompt.personalityContext ?? "",
    `Health: ${outOf20(prompt.health)} Hunger: ${outOf20(prompt.hunger, hungerScale(prompt))}`,
    prompt.closedIn
      ? "You are closed in, with a block or a shut door on every side: no mob can reach you here."
      : "",
    `Occupation: ${prompt.occupation ?? "unassigned"}`,
    prompt.community ? `Your community: ${prompt.community}` : "",
    formatMembers(prompt),
    // Without it, three logs were read as "inventory is full", and put away over and over.
    `Inventory: ${formatInventory(prompt.inventory) || "empty"}${prompt.usedSlots === undefined ? "" : ` (${prompt.usedSlots} of 36 slots used)`}`,
    // "none" was read as "nothing needs doing".
    prompt.settlementNeeds.length ? `Settlement needs: ${prompt.settlementNeeds.join(", ")}` : "",
    prompt.surroundings
      ? formatSurroundings(prompt.surroundings)
      : `Nearby citizens: ${prompt.nearbyCitizens.map(sanitizePromptText).join(", ") || "not seen from here"}`,
    prompt.ownPlaces?.length ? formatOwnPlaces(prompt.ownPlaces) : "",
    prompt.ownPlaces?.length === 0 ? "You have no bed, chest or farm of your own." : "",
    prompt.ownShelter ? formatOwnShelter(prompt.ownShelter, prompt.closedIn) : "",
    prompt.ownShelter === null ? "You have no shelter of your own yet." : "",
    prompt.lastChosenActionOutcome
      ? `Your last chosen action receipt: ${formatActionOutcome(prompt.lastChosenActionOutcome)}`
      : "",
    prompt.resting
      ? `After that you chose rest ${prompt.resting.times === 1 ? "once" : `${prompt.resting.times} times in a row`}, for ${prompt.resting.minutes < 1 ? "less than a minute" : `about ${prompt.resting.minutes} minute${prompt.resting.minutes === 1 ? "" : "s"}`} so far. You made and gathered nothing in that time.`
      : "",
    prompt.lastAutomaticActionOutcome
      ? `Automatic actions (not chosen by you) since ${prompt.lastChosenActionOutcome ? "your last chosen action" : "receipt recording began"}: ${prompt.lastAutomaticActionOutcome.count}; latest [${prompt.lastAutomaticActionOutcome.source}]: ${formatActionOutcome(prompt.lastAutomaticActionOutcome)}`
      : "",
    prompt.bulletin ?? "",
    `Relevant memories: ${prompt.memories.slice(0, MAX_PROMPT_MEMORIES).map(sanitizePromptText).join(" | ") || "none"}`,
    prompt.gameFacts?.length
      ? `Relevant Minecraft facts:\n- ${prompt.gameFacts.slice(0, 8).join("\n- ")}`
      : "",
    prompt.communicationGuide ?? "",
    "Choose the single most useful high-level goal.",
  ]
    .filter(Boolean)
    .join("\n");
}
