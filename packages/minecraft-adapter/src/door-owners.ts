import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { Vec3 } from "@civ/shared";

/** What is on record about who lives where, seen from one citizen. */
export type HomeRecords = {
  /** A recorded building or the doorway of a home, from corner to corner. */
  buildings: Array<{ min: Vec3; max: Vec3; mine: boolean }>;
  /** Beds and chests on record. `mine`: this citizen lives here, or the chest is its group's. */
  things: Array<{ cell: Vec3; mine: boolean }>;
};
type Inside = (cell: Vec3) => boolean;
/** `foreign`: the door leads to someone else's place. `inside`: is a cell in that place? */
type Door = { foreign: boolean; inside: Inside };

const FRESH_MS = 5_000;
/** The largest room that is looked at. Anything bigger counts as the outside. */
const ROOM_CELLS = 700;
/** Without a closed room behind the door, how near a recorded thing has to be to belong to it. */
const NEAR_BLOCKS = 6;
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

function judge(bot: Bot, records: HomeRecords, door: Vec3): Door {
  const buildings = records.buildings.filter((box) => within(door, box));
  if (buildings.length > 0) {
    return {
      foreign: !buildings.some((box) => box.mine),
      inside: (cell) => buildings.some((box) => within(cell, box)),
    };
  }
  const nobody = { foreign: false, inside: () => false };
  if (records.things.length === 0) return nobody;
  const rooms = roomsBehind(bot, door);
  const inside: Inside = (cell) => rooms.has(keyOf(cell));
  const near = records.things.filter(({ cell }) =>
    rooms.size > 0
      ? inside(cell)
      : Math.abs(cell.y - door.y) <= 3 &&
        Math.hypot(cell.x - door.x, cell.z - door.z) <= NEAR_BLOCKS,
  );
  return { foreign: near.length > 0 && !near.some((thing) => thing.mine), inside };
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
