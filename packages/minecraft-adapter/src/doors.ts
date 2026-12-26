/** Doors and gates on a trip: which ones it may use, opening them, and shutting them again. */
import type { Bot } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import type { ActionResult, Vec3 } from "@civ/shared";
import { doorOwner } from "./door-owners.js";
import {
  Move,
  type Direction,
  type RouteBlock,
  type RouteMove,
  type RoutePlanner,
} from "./route-move.js";

/** A way round of up to this many steps is taken before going through a door, open or closed. */
const DOOR_COST = 20;

const isDoor = (block: { name?: string } | null | undefined): boolean =>
  Boolean(block?.name?.endsWith("_door"));
const isGate = (block: { name?: string } | null | undefined): boolean =>
  Boolean(block?.name?.endsWith("_fence_gate"));
const isBarrier = (block: { name?: string } | null | undefined): boolean =>
  isDoor(block) || isGate(block);

function blockAt(bot: Bot, { x, y, z }: Vec3): RouteBlock | null {
  return bot.blockAt(new Vec3Class(x, y, z)) as unknown as RouteBlock | null;
}

const isOpen = (bot: Bot, cell: Vec3): boolean | undefined =>
  blockAt(bot, cell)?.getProperties?.().open;

const keyOf = ({ x, y, z }: Vec3) => `${x},${y},${z}`;

/** The lower half stands for the whole door. */
function lowerHalf(bot: Bot, at: Vec3): Vec3 {
  const cell = {
    x: Math.floor(at.x),
    y: Math.floor(at.y),
    z: Math.floor(at.z),
  };
  const upper = blockAt(bot, cell)?.getProperties?.().half === "upper";
  return upper ? { ...cell, y: cell.y - 1 } : cell;
}

/** A door is a thin panel on one side of its cell. Is the middle of the cell free along `dir`? */
function laneIsFree(door: RouteBlock, dir: Direction): boolean {
  // The body is 0.6 wide and walks along the middle.
  const [low, high] = dir.x !== 0 ? [2, 5] : [0, 3];
  return (door.shapes ?? []).every((shape) => shape[low]! >= 0.8 || shape[high]! <= 0.2);
}

/** The highest step up, in blocks, that the pathfinder jumps. */
const JUMP = 1.2;

/** Is the way free from a cell to the one beside it that is one block higher (1), level (0) or one block lower (-1)? */
function canStepInto(planner: RoutePlanner, node: RouteMove, dir: Direction, dy: number): boolean {
  const floor = planner.getBlock(node, dir.x, dy - 1, dir.z);
  if (!floor.physical || isGate(floor)) return false;
  // Going down, the body is still up here when its head comes in under the lintel.
  if (dy < 0) return planner.getBlock(node, dir.x, 1, dir.z).safe;
  if (dy === 0) return true;
  const start = planner.getBlock(node, 0, -1, 0);
  return planner.getBlock(node, 0, 2, 0).safe && floor.height - start.height <= JUMP;
}

/**
 * Into the cell of a door or gate, level, one block up or one block down. The pathfinder takes every door, open or not,
 * for a wall, an open gate for a block to stand on, and a closed one it only enters on the level. A closed one is opened
 * once, by hand, so not an iron one. An open one is never closed to get past it.
 */
function through(
  planner: RoutePlanner,
  node: RouteMove,
  dir: Direction,
  dy: number,
): RouteMove | undefined {
  const lower = planner.getBlock(node, dir.x, dy, dir.z);
  const gate = isGate(lower);
  if (!gate && !isDoor(lower)) return undefined;
  const head = planner.getBlock(node, dir.x, dy + 1, dir.z);
  const { open, half } = lower.getProperties?.() ?? {};
  if (gate ? !head.safe : lower.name !== head.name || half !== "lower") return undefined;
  if (gate && !open && dy === 0) return undefined;
  if (!canStepInto(planner, node, dir, dy)) return undefined;
  const cost = gate ? 1 + Math.abs(dy) : DOOR_COST;
  const cell = { x: node.x + dir.x, y: node.y + dy, z: node.z + dir.z };
  const into = (clicks: RouteMove["toPlace"]) =>
    new Move(cell.x, cell.y, cell.z, node.remainingBlocks, cost, [], clicks);
  if (gate ? open : laneIsFree(lower, dir)) return into([]);
  if (open || lower.name === "iron_door") return undefined;
  return into([{ ...cell, dx: 0, dy: 0, dz: 0, useOne: true }]);
}

export function throughDoor(planner: RoutePlanner, node: RouteMove, dir: Direction): RouteMove[] {
  return [0, 1, -1].flatMap((dy) => through(planner, node, dir, dy) ?? []);
}

/** The pathfinder would stand on top of a gate, also of an open one, which holds nobody. */
export function standsOnGate(bot: Bot, { x, y, z }: Vec3): boolean {
  return isGate(blockAt(bot, { x, y: y - 1, z }));
}

/** Out of the cell of a door: not through its panel, and not cutting the corner of its frame. */
export function leavesDoorFreely(planner: RoutePlanner, node: RouteMove, move: RouteMove): boolean {
  const door = planner.getBlock(node, 0, 0, 0);
  if (!isDoor(door)) return true;
  const dir = { x: Math.sign(move.x - node.x), z: Math.sign(move.z - node.z) };
  if (dir.x !== 0 && dir.z !== 0) return false;
  if (dir.x === 0 && dir.z === 0) return true;
  // Opened on the way in, the panel stands along the way in, and so out of the way straight on.
  if (node.toPlace.some((place) => place.useOne)) return !laneIsFree(door, dir);
  return laneIsFree(door, dir);
}

/** The pathfinder aims for the top of whatever fills a cell. In a doorway that is the top of the door. */
export function aimThroughDoorways(bot: Bot, path: Vec3[]): void {
  for (const node of path) {
    const cell = {
      x: Math.floor(node.x),
      y: Math.floor(node.y) - 1,
      z: Math.floor(node.z),
    };
    const door = blockAt(bot, cell);
    if (!door || !isDoor(door) || door.getProperties?.().half !== "lower") continue;
    node.x = cell.x + 0.5;
    node.y = cell.y;
    node.z = cell.z + 0.5;
  }
}

type OpenedDoor = {
  cell: Vec3;
  passed: boolean;
  since: number;
  tries: number;
  why: string;
  /** The click that opens it was given up. Its answer may still come. */
  late?: boolean;
  /** A click to shut it got no answer. A second one before this time could open it again. */
  retryAt?: number;
};
type DoorCare = {
  trips: number;
  opened: Map<string, OpenedDoor>;
  /** Doors that stayed as they were after a click, and until when to leave them alone. */
  stubborn: Map<string, number>;
  /** Doors of others that the search for a route came upon and left out. */
  notMine: Set<string>;
  click: (block: Parameters<Bot["activateBlock"]>[0]) => Promise<void>;
  path: Vec3[];
};
const cares = new WeakMap<Bot, DoorCare>();
/** Every body of this program, so that two of them do not work the same door against each other. */
const bodies = new Set<Bot>();
/** Clicks the server has not answered yet. Bodies in different worlds can click at the same coordinates. */
const waiting = new Set<{ key: string; bot: Bot; answer: Promise<void> }>();

const unanswered = (bot: Bot, key: string) =>
  [...waiting].find((click) => click.key === key && sameWorld(bot, click.bot));

/** An answer to a click is waited for this long, and for as many ticks of the body, so not less when all is slow. */
const CLICK_ANSWER_MS = 2_000;
const CLICK_ANSWER_TICKS = 40;
/** A body that is gone has no ticks. */
const CLICK_ANSWER_MOST_MS = 5_000;
const STUBBORN_MS = 20_000;
/** Shutting stops being tried after this long. */
const FORGET_MS = 60_000;
/** How long a trip waits at its end for a door it can still reach, in ticks of the body, so not less when all is slow. */
const SHUT_AT_END_TICKS = 30;
/** No longer than this, also while an answer to a click is due. */
const SHUT_AT_END_MS = 6_000;
/** A click that shuts a door is repeated only this long after the first went unanswered. */
const RETRY_MS = 3_000;
const REACH = 4.4;
/** From here on a door that was opened and not walked through is shut before it gets out of reach. */
const LEAVING = 3;

const sameWorld = (a: Bot, b: Bot): boolean =>
  a === b || Boolean(a.players?.[b.username]?.entity ?? b.players?.[a.username]?.entity);

function isMoving(bot: Bot): boolean {
  const api = (bot as unknown as { pathfinder?: { isMoving?: () => boolean } }).pathfinder;
  return Boolean(api?.isMoving?.());
}

/**
 * May a route make this move? Never through a door or gate of someone else, except out of their place by one that is
 * already open.
 */
export function mayUseDoor(bot: Bot, from: Vec3, move: RouteMove): boolean {
  const cell = {
    x: Math.floor(move.x),
    y: Math.floor(move.y),
    z: Math.floor(move.z),
  };
  const clicked = move.toPlace.find((place) => place.useOne);
  const door = clicked ?? (isBarrier(blockAt(bot, cell)) ? cell : undefined);
  if (!door) return true;
  const care = cares.get(bot);
  const lower = lowerHalf(bot, door);
  if (clicked && (care?.stubborn.get(keyOf(lower)) ?? 0) > Date.now()) return false;
  const owner = doorOwner(bot, lower);
  if (!owner.foreign) return true;
  if (!clicked && owner.inside(from)) return true;
  care?.notMine.add(keyOf(lower));
  return false;
}

/** The same for a cell that the body steps into without a route. */
export function mayEnterCell(bot: Bot, from: Vec3, { x, y, z }: Vec3): boolean {
  return mayUseDoor(bot, from, new Move(x, y, z, 0, 0));
}

/** Is this a gate that a trip may go through, and open if it is shut? Then it is no fence that ends the way. */
export function isWayThroughGate(bot: Bot, from: Vec3, cell: Vec3): boolean {
  if (!isGate(blockAt(bot, cell))) return false;
  const { x, y, z } = cell;
  const click = { x, y, z, dx: 0, dy: 0, dz: 0, useOne: true };
  return mayUseDoor(bot, from, new Move(x, y, z, 0, 0, [], isOpen(bot, cell) ? [] : [click]));
}

const BLOCKED = "the body stands in it";
const overlaps = (cell: Vec3, at: Vec3): boolean =>
  Math.abs(at.x - cell.x - 0.5) < 0.8 &&
  Math.abs(at.z - cell.z - 0.5) < 0.8 &&
  at.y > cell.y - 1.8 &&
  at.y < cell.y + 2;

/** Whoever stands in the doorway: a citizen of this program, or any other player or mob. */
function standsIn(bot: Bot, cell: Vec3): Bot | "someone" | undefined {
  for (const other of bodies) {
    if (other === bot || !other.entity?.position || !sameWorld(bot, other)) continue;
    if (overlaps(cell, other.entity.position)) return other;
  }
  const others = Object.values(bot.entities ?? {});
  const there = others.some(
    (entity) =>
      entity !== bot.entity &&
      ["player", "mob", "animal", "hostile", "passive"].includes(entity.type) &&
      overlaps(cell, entity.position),
  );
  return there ? "someone" : undefined;
}

/**
 * Clicks a door that is not `open` yet, and waits for the server's answer. A click is over once it is sent: looking at
 * the door too early shows the old state, and a second click would undo the first. The state is read again right before
 * the click goes out, after the body has turned to the door. False if the door did not answer.
 */
async function setDoor(bot: Bot, care: DoorCare, cell: Vec3, open: boolean): Promise<boolean> {
  const key = keyOf(cell);
  // No pause without a reason: until the click is noted, the next tick would send another.
  const other = unanswered(bot, key);
  if (other) await other.answer;
  const block = bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z));
  if (!block || !isBarrier(block)) return true;
  if (isOpen(bot, cell) === open) return true;
  // Mineflayer turns the head first and clicks some ticks later. The turn is done by now, so it is left out.
  const { lookAt } = bot;
  bot.lookAt = () => Promise.resolve();
  let sent: Promise<void>;
  try {
    sent = care.click(block);
  } finally {
    bot.lookAt = lookAt;
  }
  const answered = sent.then(async () => {
    const since = Date.now();
    let ticks = 0;
    const onTick = () => {
      ticks += 1;
    };
    bot.on("physicsTick", onTick);
    const waited = () => Date.now() - since;
    const goesOn = () =>
      waited() < CLICK_ANSWER_MS || (ticks < CLICK_ANSWER_TICKS && waited() < CLICK_ANSWER_MOST_MS);
    while (isOpen(bot, cell) === !open && goesOn()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    bot.removeListener("physicsTick", onTick);
    // Before anybody who waits for this answer goes on, and clicks as well.
    const door = care.opened.get(key);
    if (open && door && isOpen(bot, cell) === false)
      Object.assign(door, { late: true, passed: true });
  });
  const answer = answered.catch(() => undefined);
  const pending = { key, bot, answer };
  waiting.add(pending);
  try {
    await answered;
  } finally {
    waiting.delete(pending);
  }
  return isOpen(bot, cell) === open;
}

async function openForTrip(bot: Bot, care: DoorCare, cell: Vec3): Promise<void> {
  const key = keyOf(cell);
  if (doorOwner(bot, cell).foreign) {
    care.notMine.add(key);
    return;
  }
  if (isOpen(bot, cell)) return;
  await bot.lookAt?.(new Vec3Class(cell.x + 0.5, cell.y + 1, cell.z + 0.5));
  if (isOpen(bot, cell)) return;
  const before = unanswered(bot, key);
  if (before) {
    await before.answer;
    if (isOpen(bot, cell)) return;
  }
  // The answer to the click before may still come, and would undo this one.
  const earlier = care.opened.get(key);
  if (earlier?.late && Date.now() - earlier.since < STUBBORN_MS) return;
  // Noted before the answer: if the trip is called off now, the door is still shut again.
  care.opened.set(key, {
    cell,
    passed: false,
    since: Date.now(),
    tries: 0,
    why: "",
  });
  if (await setDoor(bot, care, cell, true)) return;
  care.stubborn.set(key, Date.now() + STUBBORN_MS);
}

/** Shuts what this body opened, as soon as it is through or turns away. Runs on every tick. */
function shutBehind(bot: Bot, care: DoorCare): void {
  const me = bot.entity?.position;
  if (!me) return;
  for (const [key, door] of care.opened) {
    if (unanswered(bot, key)) continue;
    const state = isOpen(bot, door.cell);
    const away = Math.hypot(
      me.x - door.cell.x - 0.5,
      me.y + 1.62 - door.cell.y - 1,
      me.z - door.cell.z - 0.5,
    );
    if (state === false && door.late && Date.now() - door.since < STUBBORN_MS) continue;
    if (state === false || Date.now() - door.since > FORGET_MS) {
      care.opened.delete(key);
      continue;
    }
    if (Math.floor(me.x) === door.cell.x && Math.floor(me.z) === door.cell.z) door.passed = true;
    if (!door.passed && away < LEAVING && care.trips > 0) continue;
    if (away > REACH) {
      door.why ||= "out of reach";
      continue;
    }
    if (overlaps(door.cell, me)) {
      door.why = BLOCKED;
      continue;
    }
    const there = standsIn(bot, door.cell);
    if (there) {
      door.why = "someone stands in it";
      const next = there === "someone" ? undefined : cares.get(there);
      if (next && away > LEAVING) {
        // The other citizen comes through after this one, and is the last to be near.
        next.opened.set(key, {
          ...door,
          passed: true,
          since: Date.now(),
          why: "",
        });
        care.opened.delete(key);
      }
      continue;
    }
    if ((door.retryAt ?? 0) > Date.now()) continue;
    if (door.tries >= 2) {
      door.why = "it does not answer";
      continue;
    }
    door.tries += 1;
    door.why = "";
    void setDoor(bot, care, door.cell, false).then(
      (shut) => {
        // Opened again in the meantime, it has a new entry, which is not this click's to remove.
        if (care.opened.get(key) !== door) return;
        if (shut) care.opened.delete(key);
        else door.retryAt = Date.now() + RETRY_MS;
      },
      () => undefined,
    );
  }
}

/** Takes over the clicks of the pathfinder on doors and gates, and shuts them again behind the body. */
export function careForDoors(bot: Bot): void {
  const activate = bot.activateBlock?.bind(bot);
  if (!activate || cares.has(bot)) return;
  const care: DoorCare = {
    trips: 0,
    opened: new Map(),
    stubborn: new Map(),
    notMine: new Set(),
    click: (block) => activate(block),
    path: [],
  };
  cares.set(bot, care);
  bodies.add(bot);
  bot.once("end", () => {
    bodies.delete(bot);
  });
  bot.activateBlock = async (block, ...rest) => {
    // Only trips open doors this way. A citizen that chooses to use a door clicks it as before.
    if (!isBarrier(block) || (care.trips === 0 && !isMoving(bot))) return activate(block, ...rest);
    return openForTrip(bot, care, lowerHalf(bot, block.position));
  };
  bot.on("physicsTick", () => {
    if (care.opened.size > 0) shutBehind(bot, care);
  });
  bot.on(
    "path_update" as never,
    ((route: { path?: Vec3[] }) => {
      care.path = route.path ?? [];
    }) as never,
  );
  // The pathfinder does not notice a door that changes, because it is still the same block.
  bot.on("blockUpdate", (before, after) => {
    if (!after || before?.name !== after.name || !isBarrier(after) || care.trips === 0) return;
    const { x, y, z } = after.position;
    if ((after.getProperties() as { open?: boolean }).open !== false) return;
    if (
      !care.path.some(
        (n) => Math.floor(n.x) === x && Math.floor(n.y) === y && Math.floor(n.z) === z,
      )
    )
      return;
    const { pathfinder } = bot as unknown as {
      pathfinder: { goal: unknown; setGoal(goal: unknown): void };
    };
    pathfinder.setGoal(pathfinder.goal);
  });
}

/** Runs a trip, and says in its result which doors it opened and could not shut again. */
export async function shuttingDoors<T extends object>(
  bot: Bot,
  trip: () => Promise<ActionResult<T>>,
): Promise<ActionResult<T & { doorsLeftOpen?: string[] }>> {
  careForDoors(bot);
  const care = cares.get(bot);
  if (care) {
    care.trips += 1;
    care.notMine.clear();
  }
  let result: ActionResult<T>;
  try {
    result = await trip();
  } finally {
    if (care) care.trips -= 1;
  }
  if (!care) return result;
  const deadline = Date.now() + SHUT_AT_END_MS;
  let ticks = 0;
  const onTick = () => {
    ticks += 1;
  };
  const stillOpen = () =>
    [...care.opened.values()].filter((door) => !door.late || isOpen(bot, door.cell));
  // Whatever called the trip off may need the body to run.
  const blocks = (cell: Vec3) =>
    Boolean(bot.entity?.position && overlaps(cell, bot.entity.position));
  const goesOn = () =>
    stillOpen().some(
      ({ cell, why, retryAt = 0 }) =>
        why !== "out of reach" &&
        !blocks(cell) &&
        (ticks < SHUT_AT_END_TICKS || unanswered(bot, keyOf(cell)) || retryAt > Date.now()),
    );
  bot.on("physicsTick", onTick);
  while (goesOn() && Date.now() < deadline && bot.entity) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  bot.removeListener("physicsTick", onTick);
  const left = stillOpen().map(({ cell, why }) => {
    const reason = blocks(cell) ? BLOCKED : why;
    return `${cell.x} ${cell.y} ${cell.z}${reason ? ` (${reason})` : ""}`;
  });
  const notes = left.map((door) => `the door it opened at ${door} is still open`);
  if (!result.success && care.notMine.size > 0) {
    const [first] = care.notMine;
    const [x, y, z] = first!.split(",").map(Number) as [number, number, number];
    const whose = doorOwner(bot, { x, y, z }).unsure ? "may belong" : "belongs";
    notes.push(`the door at ${x} ${y} ${z} ${whose} to someone else and was not used`);
  }
  if (notes.length === 0) return result;
  if (result.success) {
    return left.length > 0 ? { ...result, data: { ...result.data, doorsLeftOpen: left } } : result;
  }
  return {
    ...result,
    error: [result.error, ...notes].join("; "),
    details: left.length > 0 ? { ...result.details, doorsLeftOpen: left } : result.details,
  };
}
