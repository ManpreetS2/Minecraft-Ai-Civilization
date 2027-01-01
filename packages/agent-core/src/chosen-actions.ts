/**
 * Actions only a citizen's own decision can start. Each does what was chosen, or says why the world did not allow it.
 */
import {
  createEvent,
  fail,
  ok,
  type ActionResult,
  type BodyObservation,
  type CitizenRecord,
  type EventBus,
  type SimEvent,
  type Vec3,
} from "@civ/shared";
import { createMemory } from "@civ/memory";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import {
  attackCitizen,
  attackHostile,
  chestStandsAlone,
  botWorldGetter,
  inWater,
  isAttackAllowed,
  countItem,
  spareItems,
  evaluateFarmPreconditions,
  findTillablePlot,
  hasLineOfSight,
  inspectFarm,
  moveTo,
  placeBlock,
  plotCells,
  sleep,
  tossItem,
  watchThrownItem,
  worldGetterFromBot,
  type SkillContext,
} from "@civ/skills";
import { Vec3 as Vec3Class } from "vec3";
import type { Goal } from "@civ/cognition";
import {
  inviteByChoice,
  joinByChoice,
  leaveByChoice,
  standingInvitations,
} from "./community-config.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import type { SettlementProject } from "./projects.js";
import { scopedHome } from "./scoped-home-binding.js";
import type { CivilizationStore } from "./store.js";
import { walkBackTo } from "./walk-back.js";

const SIGHT = 32;
/** As far as attackHostile goes after a mob. */
const HOSTILE_REACH = 24;
/** Cells to put something down in, nearest first. */
const BESIDE = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
] as const;
const PICKUP_WAIT_MS = 4_000;
/** Close enough to throw something to someone. */
const THROW_REACH = 3.5;
/** Walks towards a citizen that keeps moving, before saying it moved away. */
const FOLLOW_WALKS = 4;
const OWN_BED_REACH = 96;

export type OwnedProject = SettlementProject & { ownerCitizenId?: string; cancelled?: boolean };

/** Whether this citizen may work on the saved project by choosing contribute_to_project. */
export function mayContribute(
  project: OwnedProject | undefined,
  citizenId: string,
): project is OwnedProject & { site: Vec3; blueprintId: string } {
  return Boolean(
    project &&
    project.type === "STRUCTURE_BUILD" &&
    project.ownerCitizenId === citizenId &&
    project.site &&
    [project.site.x, project.site.y, project.site.z].every(Number.isFinite) &&
    typeof project.blueprintId === "string" &&
    project.blueprintId &&
    !project.cancelled &&
    ["PLANNED", "PROCURING", "READY_TO_BUILD", "BUILDING", "BLOCKED"].includes(project.status),
  );
}

/**
 * The goals that cannot succeed for this citizen, whatever it targets, until its membership, invitations, project or the
 * roster change. Anything it could still bring about, or could learn by trying (nobody in sight), stays
 * offered. What it carries is judged apart, by emptyHandedGoals.
 */
/** Its own shelter stands and was checked from inside. */
export const hasFinishedShelter = (project: { type?: string; status?: string } | undefined) =>
  project?.type === "STARTER_SHELTER" && project.status === "COMPLETED";

export function impossibleGoals(
  store: CivilizationStore,
  citizenId: string,
  rosterSize: number,
): Goal[] {
  const goals = new Set<Goal>();
  const member = store.getCommunityDirectory().communityOf(citizenId) !== undefined;
  if (!member) goals.add("leave_community").add("invite_citizen");
  if (member || standingInvitations(store, citizenId).length === 0) goals.add("join_community");
  // The whole roster, dead or alive, so the offer never tells that someone died.
  if (rosterSize < 2) goals.add("give_item").add("attack_citizen").add("invite_citizen");
  let project: OwnedProject | undefined;
  try {
    const saved = communityPhysicalState(store).forCitizen(citizenId).loadConstructionProject();
    project = saved ? (JSON.parse(saved) as OwnedProject) : undefined;
  } catch {
    /* No scope of its own: the executor refuses it as well. */
  }
  if (!mayContribute(project, citizenId)) goals.add("contribute_to_project");
  if (!hasFinishedShelter(project)) goals.add("go_home");
  return [...goals];
}

/**
 * Whether a choice to sleep can find a bed: a home's, one it placed or was given, or one it carries. With none, a citizen
 * chose to sleep eight times in a run.
 */
export function hasBed(
  store: CivilizationStore,
  citizenId: string,
  inventory: readonly { name: string }[],
): boolean {
  return (
    !store.hasScopedOwnership() ||
    inventory.some((item) => item.name.endsWith("_bed")) ||
    store.getCitizenHome(citizenId)?.status === "active" ||
    communityPhysicalState(store)
      .forCitizen(citizenId)
      .accessibleAssets()
      .some((asset) => asset.kind === "bed")
  );
}

const goodsBesideChest = (items: readonly { name: string; count: number }[]) =>
  [...spareItems(items).keys()].some((name) => name !== "chest");

/**
 * Goals that need something in the bag. With an empty one a citizen chose to put things away 140 times in a run, each
 * time to fail in the same way.
 */
export function emptyHandedGoals(
  { inventory, food }: Pick<BodyObservation, "inventory" | "food">,
  /** Where only chests it may use count: whether it knows of one. */
  hasChest: boolean,
  sharesChest = false,
): Goal[] {
  const knowledge = minecraftKnowledge();
  const goals: Goal[] = [];
  // A chest in the bag is put down first, for the other things.
  const holdsChest = inventory.some((item) => item.name === "chest");
  // For a group's chest anything may be meant, and named.
  const storable = sharesChest
    ? inventory.some((item) => item.name !== "chest")
    : goodsBesideChest(inventory);
  if (!storable || !(hasChest || holdsChest)) goals.push("deposit");
  const canEat = (name: string) =>
    knowledge.isFood(name) && knowledge.canEatNow({ hunger: food ?? 0 }, name);
  if (!inventory.some((item) => canEat(item.name))) goals.push("eat");
  return goals;
}

const nameOf = (store: CivilizationStore, id: string) => store.getCitizen(id)?.name ?? id;

type Perceived = { record: CitizenRecord; username: string; position: Vec3 };

function namedCitizen(
  store: CivilizationStore,
  name: string | undefined,
): CitizenRecord | undefined {
  const wanted = name?.trim().toLowerCase();
  if (!wanted) return undefined;
  return store
    .getCitizens()
    .find((citizen) =>
      [citizen.id, citizen.name, citizen.minecraftUsername].some(
        (value) => value.toLowerCase() === wanted,
      ),
    );
}

/** Another living citizen this one can perceive right now. An unknown name and an unseen citizen read the same. */
function perceive(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
): Perceived | undefined {
  const record = namedCitizen(store, name);
  if (!record || record.id === ctx.citizenId || record.status === "dead") return undefined;
  const seen = ctx.body
    .nearbyPlayers(SIGHT)
    .find((player) => player.username.toLowerCase() === record.minecraftUsername.toLowerCase());
  return seen?.position ? { record, username: seen.username, position: seen.position } : undefined;
}

/** As `perceive`, and with nothing in the way. */
function inSight(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
): Perceived | undefined {
  const target = perceive(ctx, store, name);
  const here = ctx.body.position();
  const seen =
    target &&
    here &&
    hasLineOfSight(
      { ...here, y: here.y + 1.6 },
      { ...target.position, y: target.position.y + 1 },
      (cell) => ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z)) ?? undefined,
      SIGHT * 2,
    );
  return seen ? target : undefined;
}

/** Tells the citizens an event names, and leaves each of them a memory of it. Nobody else learns of it. */
function tell(
  store: CivilizationStore,
  events: EventBus,
  event: SimEvent & { payload: { summary: string } },
  citizenIds: readonly string[],
  about: (reader: string) => string | undefined,
): void {
  events.emit(event);
  for (const id of citizenIds)
    store.safeWrite("addMemory", () =>
      store.addMemory(createMemory(id, "social", event.payload.summary, 0.5, about(id)), {
        sourceEventId: event.id,
      }),
    );
}

const tellBoth = (
  store: CivilizationStore,
  events: EventBus,
  event: SimEvent & { payload: { summary: string } },
  both: readonly [string, string],
) => tell(store, events, event, both, (id) => both.find((other) => other !== id));

const notSeen = (name: string | undefined) =>
  fail("ENTITY_NOT_FOUND", `You cannot see a citizen called ${name ?? "(no name)"}`, 0, true);

export async function attackNamedCitizen(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
): Promise<ActionResult> {
  const target = perceive(ctx, store, name);
  return target ? attackCitizen(ctx, target.username) : notSeen(name);
}

/**
 * Where to look so that a thrown item comes down at the other's feet, a little on the far side: nearer to them than to
 * the thrower. Thrown at eye level it lands three blocks away, past anyone close enough to be given something.
 */
export function throwAim(from: Vec3, to: Vec3): Vec3 {
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  const distance = Math.hypot(dx, dz);
  if (distance < 0.1) return to;
  const past = 1 + 0.75 / distance;
  return { x: from.x + dx * past, y: to.y, z: from.z + dz * past };
}

/**
 * Walk to a citizen in sight, after it if it walks on, and throw it the named item. It counts, and is recorded as a
 * gift, only when the very items thrown were seen to reach that citizen, all of them.
 */
export async function giveItem(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
  itemName: string | undefined,
  count: number,
  events: EventBus,
): Promise<ActionResult> {
  const item = itemName ? minecraftKnowledge().normalizeItemName(itemName) : "";
  if (!item) return fail("INVALID_ARGUMENT", "No item was named", 0, false);
  if (countItem(ctx, item) < count)
    return fail("ITEM_NOT_FOUND", `You do not hold ${count} ${item}`, 0, false);
  const giverId = ctx.citizenId;
  if (!giverId) return fail("ACCESS_DENIED", "No authenticated citizen", 0, false);
  let target = inSight(ctx, store, name);
  let stuck: string | undefined;
  for (let walks = 0; ; walks++) {
    if (!target) return notSeen(name);
    const here = ctx.body.position();
    const { x, y, z } = target.position;
    if (walks > 0 && here && Math.hypot(here.x - x, here.y - y, here.z - z) <= THROW_REACH) break;
    if (stuck ?? walks === FOLLOW_WALKS)
      return fail("TARGET_UNREACHABLE", stuck ?? `${target.username} moved away`, 0, true);
    const walked = await moveTo(ctx, target.position, 2);
    if (ctx.signal?.aborted) return fail("CANCELLED", "Giving cancelled", 0, false);
    if (!walked.success) stuck = walked.error;
    target = inSight(ctx, store, name);
  }

  const recipient = ctx.bot.players[target.username]?.entity;
  if (!recipient) return notSeen(name);
  const before = countItem(ctx, item);
  const watch = watchThrownItem(ctx.bot, item, count, recipient.id);
  try {
    const from = ctx.body.position() ?? target.position;
    const aim = throwAim(from, target.position);
    const thrown = await tossItem(ctx, item, count, "TRANSFER", aim);
    if (!thrown.success) return thrown;
    const seen = await watch.settle(PICKUP_WAIT_MS, ctx.signal);
    // A throw the server refused comes back into the inventory.
    const left = countItem(ctx, item) <= before - count;
    if (!seen.confirmed || !left) {
      const what = seen.takenByOther
        ? "someone else was seen to pick some of it up"
        : seen.received > 0 && seen.received < count
          ? `${target.username} was seen to pick up only ${seen.received}`
          : `${target.username} was not clearly seen to pick it all up`;
      return fail("TRANSFER_INCOMPLETE", `${count} ${item} was thrown, but ${what}`, 0, false);
    }
  } finally {
    watch.stop();
  }
  // Only the two who took part know of it. It says what moved, not what either should feel about it.
  const both = [giverId, target.record.id] as const;
  const summary = `${nameOf(store, giverId)} gave ${count} ${item} to ${target.record.name}`;
  const payload = {
    item,
    count,
    giver: giverId,
    receiver: target.record.id,
    gift: true,
    summary,
    visibility: { class: "directed", audienceIds: both },
  };
  tellBoth(
    store,
    events,
    { ...createEvent("ItemTransferCompleted", payload, giverId), payload },
    both,
  );
  return ok({ item, count, to: target.username }, 0);
}

/** Those who remain are told that it left, and nothing of why. */
export function leaveCommunity(
  ctx: SkillContext,
  store: CivilizationStore,
  events: EventBus,
): ActionResult {
  const leaver = ctx.citizenId;
  const left = leaver ? leaveByChoice(store, leaver) : undefined;
  if (!leaver || !left) return fail("INVALID_ARGUMENT", "You belong to no community", 0, false);
  const remaining = store.getCommunityDirectory().membersOf(left);
  if (remaining.length > 0) {
    const payload = {
      communityId: left,
      summary: `${nameOf(store, leaver)} left ${left}`,
      visibility: { class: "directed", audienceIds: remaining },
    };
    const event = { ...createEvent("CommunityLeft", payload, leaver), payload };
    tell(store, events, event, remaining, () => leaver);
  }
  return ok({ left }, 0);
}

/** The other current members of this citizen's own community, by name. Undefined for a citizen in none. */
export function fellowMembers(store: CivilizationStore, citizenId: string): string[] | undefined {
  const directory = store.getCommunityDirectory();
  const own = directory.communityOf(citizenId);
  if (!own) return undefined;
  const others = directory.membersOf(own).filter((id) => id !== citizenId);
  return others.map((id) => nameOf(store, id)).sort();
}

/** A member invites a citizen it can actually see. Only that citizen is told. */
export function inviteNamedCitizen(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
): ActionResult {
  if (!ctx.citizenId || !store.getCommunityDirectory().communityOf(ctx.citizenId))
    return fail("ACCESS_DENIED", "Only a member of a community can invite", 0, false);
  const target = inSight(ctx, store, name);
  if (!target) return notSeen(name);
  return inviteByChoice(store, ctx.citizenId, target.record.id)
    ? ok({ invited: target.username }, 0)
    : fail("CLAIM_CONFLICT", `${target.username} is already in your community`, 0, false);
}

/** Accept a standing invitation from the named citizen, who is told: it is the answer to what it asked. */
export function joinCommunity(
  ctx: SkillContext,
  store: CivilizationStore,
  name: string | undefined,
  events: EventBus,
): ActionResult {
  if (!ctx.citizenId) return fail("ACCESS_DENIED", "No authenticated citizen", 0, false);
  if (store.getCommunityDirectory().communityOf(ctx.citizenId))
    return fail("CLAIM_CONFLICT", "Leave your community before joining another", 0, false);
  const inviter = namedCitizen(store, name);
  const joined = inviter && joinByChoice(store, ctx.citizenId, inviter.id);
  if (!joined)
    return fail(
      "ACCESS_DENIED",
      `You have no standing invitation from ${name ?? "(no name)"}`,
      0,
      false,
    );
  const both = [ctx.citizenId, inviter.id] as const;
  const payload = {
    communityId: joined,
    inviter: inviter.id,
    summary: `${nameOf(store, ctx.citizenId)} accepted ${inviter.name}'s invitation and joined ${joined}`,
    visibility: { class: "directed", audienceIds: both },
  };
  tellBoth(store, events, { ...createEvent("CommunityJoined", payload, both[0]), payload }, both);
  return ok({ joined }, 0);
}

/** Sleep in the citizen's home bed, a bed it placed or was given, or one it holds and can legally put down. */
export async function sleepInBed(
  ctx: SkillContext,
  store: CivilizationStore,
  run: {
    sleepAtHome: () => Promise<ActionResult>;
    place: (work: (scoped: SkillContext) => Promise<ActionResult>) => Promise<ActionResult>;
    /** Where the citizen is still building. */
    inTheWay: (cell: Vec3) => boolean;
  },
): Promise<ActionResult> {
  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!ctx.citizenId || !dimension)
    return fail("ACCESS_DENIED", "Sleeping requires a known citizen and dimension", 0, false);
  const citizenId = ctx.citizenId;
  const home = store.hasCommunities()
    ? scopedHome(store, citizenId, ctx.bot.game.dimension)
    : store.getCitizenHome(citizenId);
  if (home?.status === "active") return run.sleepAtHome();

  const facts = minecraftKnowledge().sleepFacts({
    timeOfDay: ctx.bot.time.timeOfDay,
    thundering: Boolean((ctx.bot as { thunderState?: number }).thunderState),
    bedPresent: true,
  });
  if (!facts.validSleepTime) return fail("NOT_SLEEP_TIME", facts.reasons.join(" "), 0, true);
  const physical = store.hasScopedOwnership()
    ? communityPhysicalState(store).forCitizen(citizenId)
    : undefined;
  const mayUse = (cell: Vec3) => {
    const owner = store.bedClaimOwner(cell);
    if (owner && owner !== citizenId) return false;
    if (!physical) return true;
    const key = physicalBlockKey(dimension, cell);
    return physical.accessibleAssets().some((asset) => asset.kind === "bed" && asset.key === key);
  };
  const sleepAt = (cell: Vec3) => sleep({ ...ctx, authorizeBed: mayUse }, cell);
  const blockName = (cell: Vec3) => ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))?.name;

  const here = ctx.body.position();
  if (!here) return fail("NOT_CONNECTED", "Not spawned", 0, true);
  const away = (cell: Vec3) => Math.hypot(cell.x - here.x, cell.y - here.y, cell.z - here.z);
  const gone = physical?.missingAssets();
  const own = (physical?.accessibleAssets() ?? [])
    .filter((asset) => asset.kind === "bed" && mayUse(asset.position))
    .filter((asset) => asset.key === physicalBlockKey(dimension, asset.position))
    .map((asset) => asset.position)
    .filter(
      (cell) => blockName(cell)?.endsWith("_bed") ?? !gone?.has(physicalBlockKey(dimension, cell)),
    )
    .sort((a, b) => away(a) - away(b))[0];
  const backToBed = async (cell: Vec3) =>
    (await walkBackTo(ctx, cell, "bed")) ?? (await sleepAt(cell));
  if (own && away(own) <= OWN_BED_REACH) return backToBed(own);

  const bed = ctx.bot.inventory.items().find((item) => item.name.endsWith("_bed"))?.name;
  // With no other bed to lie down in, the way back is worth trying however far it is.
  if (!bed && own) return backToBed(own);
  if (!bed) return fail("BED_MISSING", "You have no bed of your own and hold none", 0, false);
  let refused: ActionResult = fail("PLACE_FAILED", "No free cell for a bed nearby", 0, true);
  const base = { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) };
  for (const [dx, dz] of BESIDE) {
    if (ctx.signal?.aborted) return fail("CANCELLED", "Sleep cancelled", 0, false);
    const cell = { x: base.x + dx, y: base.y, z: base.z + dz };
    if (!["air", "cave_air"].includes(blockName(cell) ?? "")) continue;
    // A bed fills two cells. Only the ones this placement filled are the citizen's.
    const parts = [
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ].map(([sx, sz]) => ({ x: cell.x + sx!, y: cell.y, z: cell.z + sz! }));
    if (parts.some(run.inTheWay)) {
      refused = standsInTheWay("bed");
      continue;
    }
    const already = new Set(parts.filter((part) => blockName(part)?.endsWith("_bed")));
    const placed = await run.place((scoped) =>
      placeBlock(scoped, bed, cell, { purpose: "chosen_sleep", item: bed }),
    );
    if (!placed.success) {
      refused = placed;
      continue;
    }
    for (const part of parts) {
      if (!already.has(part) && blockName(part) === bed)
        physical?.registerAsset("bed", dimension, part);
    }
    return sleepAt(cell);
  }
  return refused;
}

export const holdsChestAndGoods = (ctx: SkillContext): boolean =>
  countItem(ctx, "chest") > 0 && goodsBesideChest(ctx.bot.inventory.items());

const standsInTheWay = (what: string): ActionResult =>
  fail(
    "PLACE_FAILED",
    `Here a ${what} would stand in the way of the shelter you are building; go a few steps away from it`,
    0,
    true,
  );

/** Put the held chest down beside the citizen, where the placement rules allow one. */
export async function placeHeldChest(
  ctx: SkillContext,
  inTheWay: (cell: Vec3) => boolean,
): Promise<ActionResult> {
  const here = ctx.body.position();
  if (!here) return fail("NOT_CONNECTED", "Not spawned", 0, true);
  let refused: ActionResult = fail("PLACE_FAILED", "No free cell for a chest nearby", 0, true);
  const fits = (cell: Vec3) => chestStandsAlone(worldGetterFromBot(ctx.bot), cell);
  // Asked again right before it is put down: another chest may have appeared during the walk.
  const scoped = {
    ...ctx,
    authorizePlacement: (cell: Vec3) => fits(cell) && (ctx.authorizePlacement?.(cell) ?? true),
  };
  for (const [dx, dz] of BESIDE) {
    if (ctx.signal?.aborted) return fail("CANCELLED", "Deposit cancelled", 0, false);
    const cell = { x: Math.floor(here.x) + dx, y: Math.floor(here.y), z: Math.floor(here.z) + dz };
    const name = ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))?.name;
    if (!["air", "cave_air"].includes(name ?? "")) continue;
    if (!fits(cell)) continue;
    if (inTheWay(cell)) {
      refused = standsInTheWay("chest");
      continue;
    }
    const placed = await placeBlock(scoped, "chest", cell, {
      purpose: "household_storage",
      item: "chest",
    });
    if (placed.success) return placed;
    refused = placed;
  }
  return refused;
}

/** Fight the nearest hostile mob a citizen may fight: one close by, or one further off, in sight and not in water. */
export async function defendAgainstHostile(ctx: SkillContext): Promise<ActionResult> {
  const within = (reach: number) =>
    ctx.body
      .nearbyEntities(reach)
      .filter((entity) => entity.hostile)
      .sort((a, b) => a.distance - b.distance);
  const mayFight = (entity: { name: string }) => isAttackAllowed(entity.name, "hostile");
  const beside = within(8);
  const close = beside.find(mayFight);
  if (close) return attackHostile(ctx, [close.name.toLowerCase()], { stopAtHealth: 6 });
  const here = ctx.body.position();
  const getBlock = botWorldGetter(ctx.bot);
  const seen = within(HOSTILE_REACH).find(
    (entity) =>
      mayFight(entity) &&
      here &&
      // Walking that far into water after a mob is how a citizen drowns.
      !inWater(
        {
          x: Math.floor(entity.position.x),
          y: Math.floor(entity.position.y),
          z: Math.floor(entity.position.z),
        },
        getBlock,
      ) &&
      hasLineOfSight(
        { ...here, y: here.y + 1.6 },
        { ...entity.position, y: entity.position.y + 1 },
        (cell) => ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z)) ?? undefined,
        HOSTILE_REACH * 2,
      ),
  );
  if (seen)
    return attackHostile(ctx, [seen.name.toLowerCase()], {
      stopAtHealth: 6,
      entityId: seen.id,
      stayDry: true,
    });
  // Only a mob that is never fought, such as a creeper, is close: attackHostile says so.
  if (beside[0]) return attackHostile(ctx, [beside[0].name.toLowerCase()], { stopAtHealth: 6 });
  return fail("ENTITY_NOT_FOUND", "No hostile mob close by, or in sight on dry land", 0, true);
}

/**
 * Farm a plot found next to water, when the citizen knows none. The plot becomes the citizen's only if it has the
 * tools to work it, nobody else owns any of it, and work actually changed it.
 */
export async function workChosenFarm(
  ctx: SkillContext,
  store: CivilizationStore,
  work: (origin: Vec3) => Promise<ActionResult>,
): Promise<ActionResult> {
  const found = await findTillablePlot(ctx);
  if (!found.success) return found;
  const { origin } = found.data;
  const gate = evaluateFarmPreconditions(inspectFarm(ctx.bot, origin, 3), {
    hoe: ctx.bot.inventory.items().some((item) => item.name.endsWith("_hoe")),
    seeds: countItem(ctx, "wheat_seeds"),
  });
  if (!gate.ok) return fail(gate.code, gate.error, 0, false);
  if (!store.hasScopedOwnership()) return work(origin);

  const dimension = ctx.bot.game?.dimension?.replace(/^minecraft:/, "");
  if (!ctx.citizenId || !dimension)
    return fail("ACCESS_DENIED", "Farming requires a known citizen and dimension", 0, false);
  const physical = communityPhysicalState(store).forCitizen(ctx.citizenId);
  const cells = plotCells(origin, 3);
  const mine = new Set(physical.accessibleAssets().map((asset) => asset.key));
  const taken = store.db.prepare("SELECT 1 FROM physical_assets WHERE resource_key=?");
  const someoneElses = cells
    .flatMap((cell) => [cell, { ...cell, y: cell.y + 1 }])
    .some((cell) => {
      const key = physicalBlockKey(dimension, cell);
      return !mine.has(key) && Boolean(taken.get(key));
    });
  if (someoneElses)
    return fail("ACCESS_DENIED", "The nearby plot belongs to someone else", 0, false);
  const added = cells.filter((cell) => physical.registerAsset("farm", dimension, cell));
  const result = await work(origin);
  const tilled = cells.some(
    (cell) => ctx.bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))?.name === "farmland",
  );
  if (!result.success && !tilled)
    for (const cell of added) physical.abandonAsset(physicalBlockKey(dimension, cell));
  return result;
}
