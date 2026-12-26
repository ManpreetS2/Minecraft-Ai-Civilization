import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";

/** What is on record about who lives where, seen from one citizen. */
export type HomeRecords = {
  /** Recorded buildings, from corner to corner. */
  buildings: Array<{ min: Vec3; max: Vec3; mine: boolean }>;
  /** Front doors of homes, or the step before them. The rest of such a home is not on record. */
  doorways?: Array<{ cell: Vec3; mine: boolean }>;
  /** Beds and chests on record. `mine`: this citizen lives here, or the chest is its group's. */
  things: Array<{ cell: Vec3; mine: boolean }>;
};
type Inside = (cell: Vec3) => boolean;
/**
 * `foreign`: the door leads to someone else's place, or nobody can tell and such a place is near (`unsure`).
 * `inside`: is a cell in that place?
 */
type Door = { foreign: boolean; inside: Inside; unsure?: boolean };

const FRESH_MS = 5_000;
/**
 * The largest home our own building rules allow: 12 by 12 with walls of 6 (BLUEPRINT_MAX_* in minecraft-knowledge, kept
 * in step by a test), and a floor and two layers of roof.
 */
const HOME = { width: 12, wallHeight: 6 };
/** The largest room that is looked at, its walls included. Anything bigger counts as the outside. */
const ROOM_CELLS = HOME.width * HOME.width * (HOME.wallHeight + 3);
/**
 * A door can be this far from a bed, a chest or the front door of the same home: from corner to corner of the largest
 * one, with the step before its front door. That is 16.3 blocks.
 */
export const HOME_REACH = Math.ceil(Math.hypot(HOME.width - 1, HOME.width));
const HOME_HEIGHT = HOME.wallHeight + 2;
const SIDES = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];
const AROUND = [...SIDES, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }];

const sources = new Map<string, () => HomeRecords>();
const known = new WeakMap<Bot, { at: number; records?: HomeRecords; doors: Map<string, Door> }>();

/** Trips of this body ask `read` whose door it is. Without it, no door is on record. */
export function setHomeRecords(username: string, read: () => HomeRecords): void {
  sources.set(username.toLowerCase(), read);
}

const keyOf = ({ x, y, z }: Vec3) => `${x},${y},${z}`;
const plus = (a: Vec3, b: Vec3) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const within = (cell: Vec3, box: { min: Vec3; max: Vec3 }) =>
  cell.x >= box.min.x &&
  cell.x <= box.max.x &&
  cell.y >= box.min.y &&
  cell.y <= box.max.y &&
  cell.z >= box.min.z &&
  cell.z <= box.max.z;

/** The closed room on one side of a door, its furniture included, and the doors in its walls. */
function roomFrom(bot: Bot, start: Vec3): { cells: Set<string>; doors: Vec3[] } | undefined {
  const cells = new Set([keyOf(start)]);
  const doors: Vec3[] = [];
  const open = [start];
  for (let cell = open.pop(); cell; cell = open.pop()) {
    const block = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
    if (!block || cells.size > ROOM_CELLS) return undefined;
    if (block.name.endsWith("_door")) doors.push(cell);
    // A bed or a chest fills its cell but is in the room. A wall or a door is where it ends.
    const furniture = /_bed$|chest$|^barrel$|_table$|furnace$|torch$|_carpet$/.test(block.name);
    if (!furniture && block.boundingBox !== "empty") continue;
    for (const side of AROUND) {
      const next = plus(cell, side);
      if (cells.has(keyOf(next))) continue;
      cells.add(keyOf(next));
      open.push(next);
    }
  }
  return { cells, doors };
}

/** Every closed room behind a door, through inner doors too. Empty when it only parts the outside. */
function roomsBehind(bot: Bot, door: Vec3): Set<string> {
  const all = new Set<string>();
  const seen = new Set<string>();
  const doors = [door];
  for (let next = doors.pop(); next && seen.size < 12; next = doors.pop()) {
    if (seen.has(keyOf(next))) continue;
    seen.add(keyOf(next));
    for (const side of SIDES) {
      const cell = plus(next, side);
      if (all.has(keyOf(cell))) continue;
      if (bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))?.boundingBox !== "empty") continue;
      const room = roomFrom(bot, cell);
      if (!room) continue;
      for (const key of room.cells) all.add(key);
      doors.push(...room.doors);
    }
  }
  return all;
}

/** The room something stands in, with all rooms that doors join to it. Empty if it is not closed. */
function roomsAround(bot: Bot, cell: Vec3): Set<string> {
  const room = roomFrom(bot, cell);
  if (!room) return new Set();
  const all = new Set(room.cells);
  for (const door of room.doors) for (const key of roomsBehind(bot, door)) all.add(key);
  return all;
}

/** Steps through the air from one side of a door to the nearest of some cells, without passing a door. */
function stepsTo(bot: Bot, door: Vec3, start: Vec3, goals: Set<string>): number {
  if (goals.size === 0) return Infinity;
  const seen = new Set([keyOf(door), keyOf(start)]);
  let edge = [start];
  for (let steps = 0; edge.length > 0; steps += 1) {
    const next: Vec3[] = [];
    for (const cell of edge) {
      if (goals.has(keyOf(cell))) return steps;
      const block = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
      if (block?.boundingBox !== "empty" || block.name.endsWith("_door")) continue;
      for (const side of AROUND) {
        const to = plus(cell, side);
        const isNear =
          Math.abs(to.x - door.x) <= HOME_REACH &&
          Math.abs(to.z - door.z) <= HOME_REACH &&
          Math.abs(to.y - door.y) <= HOME_HEIGHT;
        if (!isNear || seen.has(keyOf(to))) continue;
        seen.add(keyOf(to));
        next.push(to);
      }
    }
    edge = next;
  }
  return Infinity;
}

/** A front door on record may be the step before it. Then this is the door itself, if it can be seen. */
function doorAt(bot: Bot, cell: Vec3): Vec3 {
  const cells = [cell, ...SIDES.map((side) => plus(cell, side))];
  const door = cells.find(({ x, y, z }) =>
    bot.blockAt(new Vec3Class(x, y, z))?.name.endsWith("_door"),
  );
  return door ?? cell;
}

function judge(bot: Bot, records: HomeRecords, door: Vec3): Door {
  const buildings = records.buildings.filter((box) => within(door, box));
  if (buildings.length > 0) {
    return {
      foreign: !buildings.some((box) => box.mine),
      inside: (cell) => buildings.some((box) => within(cell, box)),
    };
  }
  const doorways = records.doorways ?? [];
  const isAt = (cell: Vec3) =>
    Math.max(Math.abs(cell.x - door.x), Math.abs(cell.y - door.y), Math.abs(cell.z - door.z)) <= 1;
  const here = doorways.filter(({ cell }) => isAt(cell));
  const marks = [
    ...records.things,
    ...doorways.map(({ cell, mine }) => ({ cell: doorAt(bot, cell), mine })),
  ];
  if (here.some(({ mine }) => mine) || marks.length === 0) {
    return { foreign: false, inside: () => false };
  }

  const rooms = roomsBehind(bot, door);
  const holds = (cell: Vec3) => rooms.has(keyOf(cell));
  const theirs = marks.filter(({ cell }) => holds(cell));
  if (here.length > 0 || theirs.length > 0) {
    return { foreign: !theirs.some(({ mine }) => mine), inside: holds };
  }
  const near = marks.filter(
    ({ cell }) =>
      Math.abs(cell.y - door.y) <= HOME_HEIGHT &&
      Math.hypot(cell.x - door.x, cell.z - door.z) <= HOME_REACH,
  );
  // This door is none of theirs if it closes a room of its own and each of theirs is in another one.
  const isElsewhere = ({ cell }: { cell: Vec3 }) =>
    rooms.size > 0 && roomsAround(bot, cell).size > 0;
  const open = near.filter((mark) => !mark.mine && !isElsewhere(mark));
  if (open.length === 0) return { foreign: false, inside: () => false };

  // Nobody can tell. It is its own if its own bed or chest is the nearest, by the way through the air.
  const goals = (mine: boolean) =>
    new Set(near.filter((mark) => mark.mine === mine).map(({ cell }) => keyOf(cell)));
  const nearest = (mine: boolean, side: Vec3) => stepsTo(bot, door, plus(door, side), goals(mine));
  const steps = SIDES.map((side) => ({
    side,
    own: nearest(true, side),
    other: nearest(false, side),
  }));
  const other = Math.min(...steps.map((step) => step.other));
  if (Math.min(...steps.map(({ own }) => own)) < other) {
    return { foreign: false, inside: () => false };
  }
  // The body may still leave by an open door from the side where their things are.
  const sides = steps.filter((step) => step.other === other && other < Infinity);
  const inside: Inside = (cell) =>
    sides.length === 1 && keyOf(cell) === keyOf(plus(door, sides[0]!.side));
  return { foreign: true, unsure: true, inside };
}

/** Whose door this is, by its lower half. If the records cannot be read, every door is someone else's. */
export function doorOwner(bot: Bot, door: Vec3): Door {
  const read = sources.get(bot.username?.toLowerCase() ?? "");
  if (!read) return { foreign: false, inside: () => false };
  let memory = known.get(bot);
  if (!memory || Date.now() - memory.at > FRESH_MS) {
    memory = { at: Date.now(), doors: new Map() };
    try {
      memory.records = read();
    } catch {
      // Stays unknown.
    }
    known.set(bot, memory);
  }
  if (!memory.records) return { foreign: true, inside: () => false };
  let owner = memory.doors.get(keyOf(door));
  if (!owner) memory.doors.set(keyOf(door), (owner = judge(bot, memory.records, door)));
  return owner;
}
