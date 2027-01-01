/** One thing a citizen can see right now, placed relative to where it stands. */
export type Sighting = { name: string; distance: number; direction: string };
/** One of the citizen's own places, with what it last saw inside when it is a chest. */
export type OwnSighting = Sighting & {
  contents?: Record<string, number>;
  /** Whether any of that can be eaten. */
  hasFood?: boolean;
};

export const BLOCK_GROUPS = [
  "trees",
  "water",
  "lava and fire",
  "ores",
  "stone",
  "crops and food plants",
  "containers",
  "beds",
  "workstations",
  "light sources",
  "building blocks",
] as const;
export type BlockGroup = (typeof BLOCK_GROUPS)[number];

export const VIEW_PARTS = [
  "weather",
  "hostiles",
  "animals",
  "otherCreatures",
  "citizens",
  "blocks",
] as const;
export type ViewPart = (typeof VIEW_PARTS)[number];

/**
 * What one citizen can see from its own eyes at one moment. Every list is nearest first and holds only what was seen,
 * so something missing means "not seen from here", never "not there".
 */
export type Surroundings = {
  /** Blocks and creatures farther than this are not looked for. */
  range: number;
  /** World clock, 0 to 23999. Absent when it is unknown or this dimension has no day. */
  timeOfDay?: number;
  /** Set when something in line of sight was left out for want of light, or because the light there is not known. */
  unlit?: "dark" | "unknown";
  /** Absent when no open sky is in sight. */
  weather?: "clear" | "rain" | "snow" | "overcast" | "wet" | "thunderstorm";
  /** Parts of this view that a work limit cut short: something missing there may still be in plain sight. */
  incomplete: ViewPart[];
  hostiles: Sighting[];
  animals: Sighting[];
  otherCreatures: Sighting[];
  citizens: Sighting[];
  /** The nearest seen block of each kind. */
  blocks: Array<Sighting & { group: BlockGroup }>;
};
