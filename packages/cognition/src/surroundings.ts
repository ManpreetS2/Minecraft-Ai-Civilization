import {
  BLOCK_GROUPS,
  sanitizePromptText,
  type OwnSighting,
  type Sighting,
  type Surroundings,
  type ViewPart,
} from "@civ/shared";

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

const PART_NAMES: Record<ViewPart, string> = {
  weather: "weather",
  hostiles: "hostile mobs",
  animals: "animals",
  otherCreatures: "other creatures",
  citizens: "other citizens",
  blocks: "blocks",
};

/** For a part of the view that was cut short, instead of saying that something was not seen. */
const CUT = "not everything was checked";

function nearestFirst(entries: string[], what: string, cut: boolean): string {
  if (!entries.length) return cut ? CUT : "not seen from here";
  const left = entries.length - MAX_LISTED;
  return (
    entries.slice(0, MAX_LISTED).join("; ") +
    (left > 0 ? `; ${left} more ${what} left out` : "") +
    (cut ? `; ${CUT}` : "")
  );
}

const oneByOne = (seen: Sighting[], cut: boolean) =>
  nearestFirst(
    seen.map((entry) => `${nameOf(entry)} ${placeOf(entry)}`),
    "farther away",
    cut,
  );

function byKind(seen: Sighting[], cut: boolean): string {
  const kinds = new Map<string, Sighting[]>();
  for (const entry of seen) kinds.set(entry.name, [...(kinds.get(entry.name) ?? []), entry]);
  return nearestFirst(
    [...kinds.values()].map((all) =>
      all.length === 1
        ? `${nameOf(all[0]!)} ${placeOf(all[0]!)}`
        : `${nameOf(all[0]!)} x${all.length}, nearest ${placeOf(all[0]!)}`,
    ),
    "kinds",
    cut,
  );
}

const MAX_OWN_PER_KIND = 2;
const MAX_CONTENTS = 16;

/** A memory of the last look inside, said as one. */
function contentsOf({ contents, hasFood }: OwnSighting): string {
  if (!contents) return "";
  const held = Object.entries(contents).filter(([, count]) => count > 0);
  if (!held.length) return " (empty when you last used it)";
  const left = held.length - MAX_CONTENTS;
  const list = held
    .slice(0, MAX_CONTENTS)
    .map(([name, count]) => `${sanitizePromptText(name).slice(0, MAX_NAME)} x${count}`);
  return ` (when you last used it, it held ${list.join(", ")}${left > 0 ? ` and ${left} more item types` : ""}${hasFood === false ? "; no food" : ""})`;
}

/** Where the citizen's own things are, in the words used for what it sees. At most two of each kind. */
export function formatOwnPlaces(places: OwnSighting[]): string {
  const listed = places.filter(
    ({ name }, i) => places.slice(0, i).filter((p) => p.name === name).length < MAX_OWN_PER_KIND,
  );
  const left = places.length - listed.length;
  return `Your own places, from memory (nearest first): ${listed
    .map((place) => `${nameOf(place)} ${placeOf(place)}${contentsOf(place)}`)
    .join("; ")}${left > 0 ? `; ${left} more farther away left out` : ""}`;
}

const TICKS_PER_MINUTE = 1_200;
const minutesText = (minutes: number) =>
  minutes < 1.5 ? "minute" : `${Math.round(minutes)} minutes`;

/** Minecraft's day starts at 06:00, and each hour is 1,000 ticks. */
function timeText(timeOfDay: number | undefined): string {
  if (timeOfDay === undefined) return "cannot be told here";
  const minutes = Math.floor((((timeOfDay + 6_000) % 24_000) * 60) / 1_000);
  const clock = [Math.floor(minutes / 60), minutes % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const phase =
    timeOfDay < 12_000
      ? `day for about another ${minutesText((12_000 - timeOfDay) / TICKS_PER_MINUTE)}`
      : timeOfDay <= 13_000
        ? "dusk, dark within a minute"
        : timeOfDay < 23_000
          ? `night, mobs appear outside in the dark; morning in about ${minutesText((23_000 - timeOfDay) / TICKS_PER_MINUTE).replace(/^minute$/, "a minute")}`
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
  const cut = (part: ViewPart) => seen.incomplete.includes(part);
  return [
    `What you see now (every direction, up to ${seen.range} blocks, only what is in line of sight; nearest first):`,
    seen.incomplete.length
      ? `- This view is incomplete: more was in range than one look checks (${seen.incomplete.map((part) => PART_NAMES[part]).join(", ")})`
      : "",
    `- Time of day: ${timeText(seen.timeOfDay)}`,
    `- Weather: ${seen.weather ? WEATHER[seen.weather] : cut("weather") ? CUT : "not seen from here"}`,
    seen.unlit === "dark"
      ? "- Light: some places in line of sight are too dark to make out"
      : seen.unlit === "unknown"
        ? "- Light: not known in some places in line of sight, so what is there is not listed"
        : "",
    `- Hostile mobs: ${oneByOne(seen.hostiles, cut("hostiles"))}`,
    `- Animals: ${byKind(seen.animals, cut("animals"))}`,
    seen.otherCreatures.length || cut("otherCreatures")
      ? `- Other creatures: ${byKind(seen.otherCreatures, cut("otherCreatures"))}`
      : "",
    `- Other citizens: ${oneByOne(seen.citizens, cut("citizens"))}`,
    `- Blocks: ${visible.join("; ") || (cut("blocks") ? CUT : "nothing notable seen from here")}`,
    unseen.length
      ? `- ${cut("blocks") ? "Not found yet, but may be in sight" : "Not seen from here"}: ${unseen.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
