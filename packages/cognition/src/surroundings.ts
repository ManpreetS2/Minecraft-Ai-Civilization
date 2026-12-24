import { BLOCK_GROUPS, sanitizePromptText, type Sighting, type Surroundings } from "@civ/shared";

const MAX_LISTED = 6;
const MAX_KINDS_PER_GROUP = 2;
const MAX_NAME = 32;

const WEATHER: Record<NonNullable<Surroundings["weather"]>, string> = {
  clear: "clear",
  rain: "raining",
  snow: "snowing",
  overcast: "dark sky, no rain falling here",
  wet: "rain or snow",
  thunderstorm: "thunderstorm",
};

/** Name length is capped because player names come from the server, not from us. */
const nameOf = (seen: Sighting) => sanitizePromptText(seen.name).slice(0, MAX_NAME);

function placeOf({ distance, direction }: Sighting): string {
  const blocks = Math.max(1, Math.round(distance));
  return `${blocks} block${blocks === 1 ? "" : "s"} ${direction}`;
}

function nearestFirst(entries: string[], what: string): string {
  if (!entries.length) return "not seen from here";
  const left = entries.length - MAX_LISTED;
  return (
    entries.slice(0, MAX_LISTED).join("; ") + (left > 0 ? `; ${left} more ${what} left out` : "")
  );
}

const oneByOne = (seen: Sighting[]) =>
  nearestFirst(
    seen.map((entry) => `${nameOf(entry)} ${placeOf(entry)}`),
    "farther away",
  );

function byKind(seen: Sighting[]): string {
  const kinds = new Map<string, Sighting[]>();
  for (const entry of seen) kinds.set(entry.name, [...(kinds.get(entry.name) ?? []), entry]);
  return nearestFirst(
    [...kinds.values()].map((all) =>
      all.length === 1
        ? `${nameOf(all[0]!)} ${placeOf(all[0]!)}`
        : `${nameOf(all[0]!)} x${all.length}, nearest ${placeOf(all[0]!)}`,
    ),
    "kinds",
  );
}

/** Minecraft's day starts at 06:00, and each hour is 1,000 ticks. */
function timeText(timeOfDay: number | undefined): string {
  if (timeOfDay === undefined) return "cannot be told here";
  const minutes = Math.floor((((timeOfDay + 6_000) % 24_000) * 60) / 1_000);
  const clock = [Math.floor(minutes / 60), minutes % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const phase =
    timeOfDay < 12_000
      ? "day"
      : timeOfDay <= 13_000
        ? "dusk"
        : timeOfDay < 23_000
          ? "night"
          : "dawn";
  return `${clock}, ${phase}`;
}

/** Facts only, and a fixed most: the number of lines, entries per line and name lengths are all capped. */
export function formatSurroundings(seen: Surroundings): string {
  const groups = BLOCK_GROUPS.map((group) => ({
    group,
    kinds: seen.blocks.filter((block) => block.group === group),
  }));
  const visible = groups
    .filter(({ kinds }) => kinds.length)
    .sort((a, b) => a.kinds[0]!.distance - b.kinds[0]!.distance)
    .map(({ group, kinds }) => {
      const listed = kinds
        .slice(0, MAX_KINDS_PER_GROUP)
        .map((kind) => `${nameOf(kind)} ${placeOf(kind)}`);
      const left = kinds.length - listed.length;
      return `${group}: ${listed.join(", ")}${left > 0 ? `, ${left} more kinds left out` : ""}`;
    });
  const unseen = groups.filter(({ kinds }) => !kinds.length).map(({ group }) => group);
  return [
    `What you see now (every direction, up to ${seen.range} blocks, only what is in line of sight; nearest first):`,
    `- Time of day: ${timeText(seen.timeOfDay)}`,
    `- Weather: ${seen.weather ? WEATHER[seen.weather] : "not seen from here"}`,
    seen.unlit === "dark"
      ? "- Light: some places in line of sight are too dark to make out"
      : seen.unlit === "unknown"
        ? "- Light: not known in some places in line of sight, so what is there is not listed"
        : "",
    `- Hostile mobs: ${oneByOne(seen.hostiles)}`,
    `- Animals: ${byKind(seen.animals)}`,
    seen.otherCreatures.length ? `- Other creatures: ${byKind(seen.otherCreatures)}` : "",
    `- Other citizens: ${oneByOne(seen.citizens)}`,
    `- Blocks: ${visible.join("; ") || "nothing notable seen from here"}`,
    unseen.length ? `- Not seen from here: ${unseen.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
