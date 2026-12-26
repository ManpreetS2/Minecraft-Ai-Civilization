/**
 * A body under water goes up for air and then to the nearest safe ground, whatever else it was doing. It is a reflex of
 * the body, not a decision: it runs on the game tick, needs no action to be running, and until the body can breathe and
 * stand nothing else moves it. Nothing in Mineflayer or the pathfinder does this: a body whose walk has ended sinks and
 * stays on the bottom, which is how Atlas drowned in smoke test 7.
 */
import type { Bot, ControlState } from "mineflayer";
import { Vec3 as Vec3Class } from "vec3";
import { HOSTILE_MOB_NAMES, type Vec3 } from "@civ/shared";
import { cellIsUnsafeToEnter, classifyHazardName } from "./hazard-nav.js";
import { isVerifiedStanding } from "./interaction.js";

/** Eyes under water this long, about a second, is not the bobbing of a body that swims along the surface. */
const UNDER_TICKS = 20;
/** Bubbles left, of 20, at which a body whose eyes are under goes up at once. */
const LOW_AIR = 6;
const SEARCH_RADIUS = 40;
const SEARCH_CELLS = 4_000;
/** No step gained for this long: look for the way again. */
const REPLAN_TICKS = 40;
/** With no way found, look again only this often. */
const RETRY_TICKS = 100;
const MAX_STEPS_JUDGED = 24;
/** A shore this near a hostile mob is passed over for one at most `DETOUR_CELLS` further, this long into an escape. */
const MOB_NEAR = 6;
const DETOUR_CELLS = 10;
const DETOUR_TICKS = 400;
/** No cell nearer to that other shore for this long, three seconds: take the nearest one after all. */
const DETOUR_STALL_TICKS = 60;
/** Eyes out of the water this long: 40 ticks give back air for eight seconds. */
const BREATHED_TICKS = 40;
/** Swimming away from a mob keeps this far from it on the way, and is worth it only for so much more distance. */
const MOB_REACH = 3;
const MIN_GAIN = 3;
const PLANTS_IN_WATER = new Set(["kelp", "kelp_plant", "seagrass", "tall_seagrass"]);
const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const;

type Sampled = { name: string; boundingBox?: string; metadata?: number; isWaterlogged?: boolean };
/** One block that would let the body out: `at` is the water cell to fill, `hold` the one beside it to float in. */
export type WaterStep = {
  at: Vec3;
  hold: Vec3;
  /** A placement may be on its way, so no other cell may be chosen. */
  sent?: boolean;
  /** The block has stood there: this escape has had its one block. */
  placed?: boolean;
};
type Reflex = {
  active: boolean;
  waiters: Set<() => void>;
  listeners: Set<() => void>;
  /** At the surface, and no shore was found that the body can climb. */
  stranded: boolean;
  /** Chosen once per escape and then kept, so that no escape ever fills two cells. */
  step?: WaterStep;
  /** The step is being placed: the body may turn to the block. */
  placing: boolean;
  /** Where to float, away from a mob. */
  refuge?: Vec3;
  /** Ticks since the eyes were last under water. */
  breathed: number;
  searchAgain: boolean;
};

const reflexes = new WeakMap<Bot, Reflex>();

function sample(bot: Bot, x: number, y: number, z: number): Sampled | null {
  return bot.blockAt(new Vec3Class(Math.floor(x), Math.floor(y), Math.floor(z))) as Sampled | null;
}

function holdsWater(block: Sampled | null): boolean {
  if (!block) return false;
  return (
    classifyHazardName(block.name) === "water" ||
    PLANTS_IN_WATER.has(block.name) ||
    Boolean(block.isWaterlogged)
  );
}

/** Judged from the blocks, not from the oxygen the server last reported: that arrives late, or never. */
export function eyesUnderWater(bot: Bot): boolean {
  const at = bot.entity?.position;
  if (!at) return false;
  const eye = at.y + ((bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62);
  const block = sample(bot, at.x, eye, at.z);
  if (!holdsWater(block)) return false;
  if (holdsWater(sample(bot, at.x, eye + 1, at.z))) return true;
  const level = block!.name === "water" ? (block!.metadata ?? 0) : 0;
  const top = level >= 8 ? 8 / 9 : 1 - (level + 1) / 9;
  return eye - Math.floor(eye) < top;
}

/**
 * The shortest way through water to a cell that `wanted` accepts, as feet cells. It passes only cells the body fits in,
 * never lava, fire or magma, and leaves the water only where the existing hazard checks allow standing.
 * Without `dive` it keeps to the surface: in a deep lake the cells below would use the search up before it gets far.
 * Cells that `shunned` names are not passed.
 */
function findWay(
  bot: Bot,
  wanted: (kind: "air" | "ground", cell: Vec3) => boolean,
  dive: boolean,
  shunned?: (cell: Vec3) => boolean,
): Vec3[] | undefined {
  const at = bot.entity.position;
  const start = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
  const seen = new Map<string, Sampled | null>();
  const block = (x: number, y: number, z: number) => {
    const key = `${x},${y},${z}`;
    let found = seen.get(key);
    if (found === undefined) seen.set(key, (found = sample(bot, x, y, z)));
    return found;
  };
  const wet = (x: number, y: number, z: number) => holdsWater(block(x, y, z));
  const open = (x: number, y: number, z: number) => {
    const here = block(x, y, z);
    if (!here || here.boundingBox === "block") return false;
    const kind = classifyHazardName(here.name);
    return !kind || kind === "water";
  };
  const burns = (x: number, y: number, z: number) => {
    const kind = classifyHazardName(block(x, y, z)?.name);
    return Boolean(kind && kind !== "water");
  };
  type Node = { cell: Vec3; from?: Node };
  const queue: Node[] = [{ cell: start }];
  const visited = new Set([`${start.x},${start.y},${start.z}`]);
  for (let i = 0; i < queue.length && queue.length < SEARCH_CELLS; i += 1) {
    const node = queue[i]!;
    const { x, y, z } = node.cell;
    const floats = wet(x, y, z);
    const breathes = !wet(x, y + 1, z) && open(x, y + 1, z);
    const stands = !floats && breathes && isVerifiedStanding(bot, node.cell);
    if (
      (stands && !cellIsUnsafeToEnter(bot, node.cell) && wanted("ground", node.cell)) ||
      (breathes && wanted("air", node.cell))
    ) {
      const way: Vec3[] = [];
      for (let step: Node | undefined = node; step; step = step.from) way.unshift(step.cell);
      return way;
    }
    const visit = (cell: Vec3) => {
      const key = `${cell.x},${cell.y},${cell.z}`;
      if (visited.has(key)) return;
      if (Math.max(Math.abs(cell.x - start.x), Math.abs(cell.z - start.z)) > SEARCH_RADIUS) return;
      if (!open(cell.x, cell.y, cell.z) || !open(cell.x, cell.y + 1, cell.z)) return;
      if (burns(cell.x, cell.y - 1, cell.z) || shunned?.(cell)) return;
      visited.add(key);
      queue.push({ cell, from: node });
    };
    if (floats) visit({ x, y: y + 1, z });
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const beside = { x: x + dx, y, z: z + dz };
      if (wet(beside.x, y, beside.z) || isVerifiedStanding(bot, beside)) visit(beside);
      // Out of the water onto ground level with its surface. A higher bank cannot be climbed from water.
      const bank = { ...beside, y: y + 1 };
      if (floats && open(x, y + 2, z) && isVerifiedStanding(bot, bank)) visit(bank);
    }
    if (dive && wet(x, y - 1, z)) visit({ x, y: y - 1, z });
  }
  return undefined;
}

const apart = (cell: Vec3, other: Vec3) =>
  Math.hypot(cell.x + 0.5 - other.x, cell.z + 0.5 - other.z);

function hostileMobs(bot: Bot): Vec3[] {
  return Object.values(bot.entities ?? {})
    .filter((mob) => mob?.position && HOSTILE_MOB_NAMES.has(mob.name ?? ""))
    .map((mob) => mob.position);
}

/** Under or right beside falling water: it pulls a body in, and the head under. */
const nearFall =
  (bot: Bot) =>
  ({ x, y, z }: Vec3) =>
    holdsWater(sample(bot, x, y + 1, z)) ||
    SIDES.some(([dx, dz]) => holdsWater(sample(bot, x + dx, y + 1, z + dz)));

/** Still, open water, or land. A way that nobody has to take leads through nothing that pulls, pushes or covers. */
const calm = (bot: Bot) => {
  const falls = nearFall(bot);
  return (cell: Vec3) => {
    const here = sample(bot, cell.x, cell.y, cell.z);
    if (falls(cell) || sample(bot, cell.x, cell.y + 2, cell.z)?.boundingBox === "block")
      return false;
    return !holdsWater(here) || (here!.name === "water" && !here!.metadata);
  };
};

/** The nearest shore, or as a detour one about as near that no hostile mob stands at. */
function findShore(bot: Bot, mayDetour: boolean): { way?: Vec3[]; detour: boolean } {
  const ground = (kind: "air" | "ground") => kind === "ground";
  const nearest = findWay(bot, ground, false);
  if (!nearest) return { way: findWay(bot, ground, true), detour: false };
  const mobs = mayDetour ? hostileMobs(bot) : [];
  const watched = (cell: Vec3) =>
    mobs.some((mob) => apart(cell, mob) < MOB_NEAR && Math.abs(cell.y - mob.y) < MOB_NEAR);
  if (!watched(nearest.at(-1)!)) return { way: nearest, detour: false };
  const easy = calm(bot);
  const other = findWay(
    bot,
    (kind, cell) => ground(kind) && !watched(cell),
    false,
    (cell) => mobs.some((mob) => apart(cell, mob) < MOB_REACH) || !easy(cell),
  );
  return other && other.length <= nearest.length + DETOUR_CELLS
    ? { way: other, detour: true }
    : { way: nearest, detour: false };
}

const sameCell = (a: Vec3, b: Vec3) => a.x === b.x && a.y === b.y && a.z === b.z;

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/** A block in this water cell, at the surface, would be a stair to safe ground one block above the water. */
function leadsOut(bot: Bot, { x, y, z }: Vec3): boolean {
  if (sample(bot, x, y, z)?.name !== "water") return false;
  for (const dy of [1, 2, 3]) {
    const above = sample(bot, x, y + dy, z);
    if (!above || above.boundingBox === "block" || classifyHazardName(above.name)) return false;
  }
  return SIDES.some(([dx, dz]) => {
    const bank = { x: x + dx, y: y + 2, z: z + dz };
    return (
      sample(bot, bank.x, y, bank.z)?.boundingBox === "block" &&
      isVerifiedStanding(bot, bank) &&
      !cellIsUnsafeToEnter(bot, bank)
    );
  });
}

/**
 * The nearest place where one block lets a stranded body out, among those `refused` gives no reason against. The body
 * then floats beside it until the block is there. A string says why there is none.
 */
export function chooseWaterStep(
  bot: Bot,
  refused: (at: Vec3) => string | undefined,
): WaterStep | string {
  const reflex = reflexes.get(bot);
  if (!reflex?.active) return "not in the water";
  if (reflex.step) return reflex.step;
  const judged = new Map<string, string | undefined>();
  let step: WaterStep | undefined;
  let why: string | undefined;
  findWay(
    bot,
    (_kind, hold) => {
      if (!holdsWater(sample(bot, hold.x, hold.y, hold.z))) return false;
      for (const [dx, dz] of SIDES) {
        const at = { x: hold.x + dx, y: hold.y, z: hold.z + dz };
        const key = `${at.x},${at.y},${at.z}`;
        if (!judged.has(key)) {
          if (!leadsOut(bot, at)) continue;
          if (judged.size >= MAX_STEPS_JUDGED) return true;
          judged.set(key, refused(at));
        }
        const reason = judged.get(key);
        if (reason) why ??= reason;
        else {
          step = { at, hold };
          return true;
        }
      }
      return false;
    },
    false,
    nearFall(bot),
  );
  if (!step) return why ?? "every bank is too high for one block to help";
  reflex.step = step;
  reflex.searchAgain = true;
  return step;
}

/** Forget a step that was refused, unless a block may already be on its way there. */
export function dropWaterStep(bot: Bot): void {
  const reflex = reflexes.get(bot);
  if (reflex && !reflex.step?.sent) reflex.step = undefined;
}

/** Floating beside the step's cell, head out of the water and clear of the cell, so that a block fits in there. */
export function isBesideWaterStep(bot: Bot, { at }: WaterStep): boolean {
  const body = bot.entity?.position;
  if (!body || eyesUnderWater(bot) || Math.abs(body.y - at.y) > 1.2) return false;
  const away = Math.max(Math.abs(body.x - at.x - 0.5), Math.abs(body.z - at.z - 0.5));
  return away > 0.85 && away < 1.6;
}

/** Runs `place` while the body may turn to the block; its keys stay with the reflex. */
export async function whilePlacingStep<T>(bot: Bot, place: () => Promise<T>): Promise<T> {
  const reflex = reflexes.get(bot);
  if (reflex) reflex.placing = true;
  try {
    return await place();
  } finally {
    if (reflex) {
      reflex.placing = false;
      reflex.searchAgain = true;
    }
  }
}

/** Afloat with no way ashore, and breathing for long enough that something else than air may come first. */
export function floatsSafely(bot: Bot): boolean {
  return isStranded(bot) && reflexes.get(bot)!.breathed >= BREATHED_TICKS;
}

/** The nearest place at the surface `distance` away from `mob` and any other, or else the furthest, if that gains. */
export function findRefuge(bot: Bot, mob: Vec3, distance: number): Vec3 | undefined {
  if (!isStranded(bot)) return undefined;
  const { x, z } = bot.entity.position;
  const mobs = [mob, ...hostileMobs(bot)].map((at) => ({
    at,
    reach: Math.min(MOB_REACH, Math.hypot(x - at.x, z - at.z) - 1),
  }));
  let best: Vec3 | undefined;
  let gained = Math.min(...mobs.map(({ at }) => Math.hypot(x - at.x, z - at.z))) + MIN_GAIN;
  findWay(
    bot,
    (_kind, cell) => {
      const away = Math.min(...mobs.map(({ at }) => apart(cell, at)));
      if (away > gained) [best, gained] = [cell, away];
      return away >= distance;
    },
    false,
    (cell) => mobs.some(({ at, reach }) => apart(cell, at) < reach) || nearFall(bot)(cell),
  );
  return best;
}

/** Floats to `refuge` at the surface. The reflex still swims, and still puts air first. True when it got there. */
export async function floatTo(
  bot: Bot,
  refuge: Vec3,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const reflex = reflexes.get(bot);
  if (!reflex?.active) return false;
  reflex.refuge = refuge;
  reflex.searchAgain = true;
  const there = () => apart(refuge, bot.entity.position) < 1;
  try {
    for (const end = Date.now() + timeoutMs; !there() && Date.now() < end;) {
      if (signal?.aborted || !isStranded(bot)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return there();
  } finally {
    reflex.refuge = undefined;
    reflex.searchAgain = true;
  }
}

/** Watch this body from now on. Call it after the movement patches, so that no other code can press its keys. */
export function installSurfaceReflex(bot: Bot): void {
  if (reflexes.has(bot) || typeof bot.once !== "function") return;
  const reflex: Reflex = {
    active: false,
    waiters: new Set(),
    listeners: new Set(),
    stranded: false,
    placing: false,
    breathed: 0,
    searchAgain: false,
  };
  reflexes.set(bot, reflex);

  let press: Bot["setControlState"] = () => undefined;
  let look: Bot["look"] = async () => undefined;
  const takeHold = () => {
    press = bot.setControlState.bind(bot);
    look = bot.look.bind(bot);
    bot.setControlState = ((key: ControlState, on: boolean) => {
      if (!reflex.active) press(key, on);
    }) as Bot["setControlState"];
    bot.look = (async (...args: Parameters<Bot["look"]>) => {
      if (!reflex.active || reflex.placing) await look(...args);
    }) as Bot["look"];
  };
  // Mineflayer adds these functions only after `createBot` has returned.
  if (typeof bot.setControlState === "function" && typeof bot.look === "function") takeHold();
  else bot.once("inject_allowed", takeHold);

  let under = 0;
  let way: Vec3[] | undefined;
  let forAir = false;
  let idle = 0;
  let sinceSearch = Infinity;
  let escaping = 0;
  /** The detour under way: the fewest cells that were left of it, and for how long it has been so. */
  let detour: { left: number; stalled: number } | undefined;
  let mayDetour = true;

  const release = () => {
    for (const key of CONTROLS) press(key, false);
  };
  const end = () => {
    if (!reflex.active) return;
    release();
    reflex.active = false;
    reflex.stranded = false;
    under = 0;
    for (const done of [...reflex.waiters]) done();
  };
  const begin = () => {
    reflex.active = true;
    reflex.stranded = false;
    reflex.step = undefined;
    reflex.refuge = undefined;
    reflex.breathed = 0;
    escaping = 0;
    detour = undefined;
    mayDetour = true;
    way = undefined;
    sinceSearch = Infinity;
    const at = bot.entity.position;
    console.log(
      `[diag water] under water at ${at.x.toFixed(1)},${at.y.toFixed(1)},${at.z.toFixed(1)} air=${bot.oxygenLevel ?? "unknown"} health=${bot.health}: swimming up`,
    );
    release();
    try {
      (bot as unknown as { pathfinder?: { setGoal(goal: null): void } }).pathfinder?.setGoal(null);
    } catch {
      // the walk ends by itself: its keys no longer do anything
    }
    for (const told of [...reflex.listeners]) told();
  };

  const swim = () => {
    const at = bot.entity.position;
    const submerged = eyesUnderWater(bot);
    const cell = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
    if (
      !submerged &&
      bot.entity.onGround &&
      !holdsWater(sample(bot, cell.x, cell.y, cell.z)) &&
      isVerifiedStanding(bot, cell)
    ) {
      console.log(`[diag water] ashore at ${cell.x},${cell.y},${cell.z} health=${bot.health}`);
      end();
      return;
    }
    reflex.breathed = submerged ? 0 : reflex.breathed + 1;
    under = submerged ? under + 1 : 0;
    escaping += 1;
    // Eating slows the body down: not while it needs air.
    if (under >= UNDER_TICKS && reflex.stranded && bot.usingHeldItem) bot.deactivateItem();
    sinceSearch += 1;
    idle += 1;
    if (detour) {
      detour.stalled += 1;
      if (detour.stalled > DETOUR_STALL_TICKS || under >= UNDER_TICKS) {
        detour = undefined;
        mayDetour = false;
        reflex.searchAgain = true;
      }
    }
    const wrongGoal = submerged !== forAir || reflex.searchAgain;
    if (way ? wrongGoal || idle > REPLAN_TICKS : wrongGoal || sinceSearch > RETRY_TICKS) {
      forAir = submerged;
      reflex.searchAgain = false;
      const { step, refuge } = reflex;
      if (submerged) {
        way = findWay(bot, (kind) => kind === "air", true);
      } else if (refuge) {
        way = findWay(bot, (_kind, cell) => sameCell(cell, refuge), false, nearFall(bot));
      } else if (
        // Only while the block is still to come: one taken away again leaves the body as stranded as before.
        step &&
        !step.placed &&
        holdsWater(sample(bot, step.at.x, step.at.y, step.at.z))
      ) {
        way = findWay(bot, (_kind, cell) => sameCell(cell, step.hold), false, nearFall(bot));
      } else {
        const shore = findShore(bot, mayDetour && escaping < DETOUR_TICKS);
        way = shore.way;
        detour = shore.detour ? (detour ?? { left: Infinity, stalled: 0 }) : undefined;
        reflex.stranded = !way;
      }
      sinceSearch = 0;
      idle = 0;
    }
    const reached = (next: Vec3) =>
      Math.hypot(next.x + 0.5 - at.x, next.z + 0.5 - at.z) < 0.3 && Math.abs(at.y - next.y) < 0.9;
    while (way && way.length > 1 && reached(way[0]!)) {
      way.shift();
      idle = 0;
    }
    if (detour && way && !submerged && way.length < detour.left)
      detour = { left: way.length, stalled: 0 };
    const next = way?.[0];
    const [dx, dz] = next ? [next.x + 0.5 - at.x, next.z + 0.5 - at.z] : [0, 0];
    const far = Math.hypot(dx, dz) > 0.15;
    if (far) {
      void look(Math.atan2(-dx, -dz), 0).catch(() => undefined);
    }
    press("forward", far);
    // Up, always, but for a way that leads down, under the edge of a roof.
    press("jump", !(submerged && next && at.y > next.y + 0.3));
  };

  bot.on("physicsTick", () => {
    if (!bot.entity?.position || bot.health <= 0) return;
    if (reflex.active) {
      swim();
      return;
    }
    under = eyesUnderWater(bot) ? under + 1 : 0;
    if (under === 0) return;
    if (under >= UNDER_TICKS || (bot.oxygenLevel ?? 20) <= LOW_AIR) begin();
  });
  bot.on("death", end);
  bot.on("end", end);
}

/** True from the moment the body starts up for air until it breathes and stands on dry ground. */
export function isSurfacing(bot: Bot): boolean {
  return reflexes.get(bot)?.active ?? false;
}

/** Afloat, with no shore in reach that the body can climb. */
export function isStranded(bot: Bot): boolean {
  const reflex = reflexes.get(bot);
  return Boolean(reflex?.active && reflex.stranded);
}

/** Calls `told` when the reflex takes the body over. Returns how to stop listening. */
export function onSurfacing(bot: Bot, told: () => void): () => void {
  const listeners = reflexes.get(bot)?.listeners;
  listeners?.add(told);
  return () => void listeners?.delete(told);
}

/** Waits until the reflex is done with the body. False when it is not after `timeoutMs`, or when `signal` aborts. */
export async function waitUntilAshore(
  bot: Bot,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const reflex = reflexes.get(bot);
  if (!reflex?.active) return true;
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    const finish = (ashore: boolean) => {
      clearTimeout(timer);
      reflex.waiters.delete(done);
      signal?.removeEventListener("abort", give);
      resolve(ashore);
    };
    const done = () => finish(true);
    const give = () => finish(false);
    const timer = setTimeout(give, timeoutMs);
    reflex.waiters.add(done);
    signal?.addEventListener("abort", give, { once: true });
  });
}
