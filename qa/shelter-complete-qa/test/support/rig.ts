/**
 * Independent rig for basic_shelter_v1 completion QA. Everything here is QA-only.
 * It drives the REAL pipeline (planCitizen + executePlan + buildShelter + obtainItem) over the offline Mineflayer craft fixture,
 * and audits the resulting WORLD with its own geometry/names (not with the production validator).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus, type BodyObservation } from "@civ/shared";
import { BASIC_SHELTER_ID, expandBlueprint, getBlueprint, resolveMaterials, worldPosition } from "@civ/minecraft-knowledge";
import { createMineflayerCraftFixture, createSharedCraftWorld, type MineflayerCraftFixture, type SharedCraftWorld } from "@civ/skills/testing";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { executePlan } from "../../../../packages/agent-core/src/executor.js";
import { planCitizen, type PlannedTask } from "../../../../packages/agent-core/src/planner.js";
import { CivilizationStore } from "../../../../packages/agent-core/src/store.js";
import { SettlementRuntime } from "../../../../packages/agent-core/src/settlement-runtime.js";

export type Ore = { x: number; y: number; z: number; block: string };
export type Citizen = {
  id: string;
  name: string;
  fx: MineflayerCraftFixture;
  store: CivilizationStore;
  runtime: SettlementRuntime;
  events: EventBus;
  dbPath: string;
};

const tmpDirs: string[] = [];
const openStores: CivilizationStore[] = [];
export function cleanupRig(): void {
  for (const s of openStores.splice(0)) {
    try { s.close(); } catch { /* closed */ }
  }
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  setNavigationBackend(createNavigationBackend("pathfinder"));
}

export function openStore(dbPath: string, id: string, name: string): CivilizationStore {
  const store = new CivilizationStore(dbPath);
  openStores.push(store);
  store.upsertCitizen({ id, name, minecraftUsername: name, createdAt: "2026-01-01T00:00:00.000Z", status: "online" });
  return store;
}

export function trees(n = 16, x0 = 4, z0 = 4): Array<{ x: number; z: number; height: number }> {
  const out: Array<{ x: number; z: number; height: number }> = [];
  for (let i = 0; i < n; i += 1) out.push({ x: x0 + (i % 5) * 2, z: z0 + Math.floor(i / 5) * 3, height: 5 });
  return out;
}
export function coal(n = 6): Ore[] {
  const out: Ore[] = [];
  for (let i = 0; i < n; i += 1) out.push({ x: -2 - (i % 3), y: 63, z: 1 + Math.floor(i / 3), block: "coal_ore" });
  return out;
}

/** Flatten a pad for building (air above grass); never deletes logs or ore. */
export function clearPad(world: Map<string, string>, origin = { x: 2, y: 64, z: 2 }, w = 12, d = 12): void {
  for (let dx = -1; dx < w + 1; dx += 1) {
    for (let dz = -1; dz < d + 1; dz += 1) {
      world.set(`${origin.x + dx},63,${origin.z + dz}`, "grass_block");
      for (let dy = 0; dy <= 4; dy += 1) {
        const key = `${origin.x + dx},${origin.y + dy},${origin.z + dz}`;
        const cur = world.get(key);
        if (!cur?.endsWith("_log") && !cur?.includes("ore")) world.set(key, "air");
      }
    }
  }
}

export function makeWorld(): { world: SharedCraftWorld } {
  const world = createSharedCraftWorld();
  return { world };
}

export function makeCitizen(args: {
  world: SharedCraftWorld;
  id?: string;
  name?: string;
  start?: { x: number; y: number; z: number };
  trees?: Array<{ x: number; z: number; height: number }>;
  ores?: Ore[];
  inventory?: Array<{ name: string; count: number }>;
  dbPath?: string;
  runtime?: SettlementRuntime;
  store?: CivilizationStore;
}): Citizen {
  const id = args.id ?? "citizen_atlas";
  const name = args.name ?? "Atlas";
  const fx = createMineflayerCraftFixture({
    sharedWorld: args.world,
    start: args.start ?? { x: 0.5, y: 64, z: 0.5 },
    trees: args.trees ?? [],
    ores: args.ores ?? [],
    inventory: args.inventory ?? [],
  });
  fx.ctx.citizenId = id;
  fx.ctx.timeoutMs = 25_000;
  let dbPath = args.dbPath;
  if (!dbPath) {
    const dir = mkdtempSync(join(tmpdir(), "shelter-qa-"));
    tmpDirs.push(dir);
    dbPath = join(dir, "civ.sqlite");
  }
  const store = args.store ?? openStore(dbPath, id, name);
  return { id, name, fx, store, runtime: args.runtime ?? new SettlementRuntime(), events: new EventBus(), dbPath };
}

export function observation(c: Citizen): BodyObservation {
  const position = c.fx.ctx.body.position() ?? { x: 0.5, y: 64, z: 0.5 };
  return {
    username: c.name,
    connected: true,
    spawned: true,
    health: 20,
    food: 18,
    position,
    inventory: c.fx.bot.inventory.items().map((item) => ({ name: item.name, count: item.count })),
    players: [],
    nearby: [],
  };
}

/** One planner+executor tick: exactly what the runtime would do for a citizen assigned NEED_HOUSING. */
export async function tick(c: Citizen, opts: { nav?: boolean } = {}): Promise<{ plan: PlannedTask; result: Awaited<ReturnType<typeof executePlan>> }> {
  if (opts.nav !== false) setNavigationBackend(c.fx.nav);
  const settlement = c.store.getSettlement();
  const plan = planCitizen({
    citizenId: c.id,
    observation: observation(c),
    settlement: {
      ...settlement,
      needs: settlement.needs?.length ? settlement.needs : ["NEED_HOUSING"],
      shelterComplete: settlement.shelterComplete,
      wood: settlement.wood,
    },
    assignedNeeds: ["NEED_HOUSING"],
  });
  const result = await executePlan(c.fx.ctx, plan, c.store, c.events, c.runtime);
  return { plan, result };
}

/** Direct buildShelter tick (bypasses the planner) with an optional abort signal. */
export async function buildTick(c: Citizen, signal?: AbortSignal): Promise<Awaited<ReturnType<typeof executePlan>>> {
  setNavigationBackend(c.fx.nav);
  if (signal) c.fx.ctx.signal = signal; else delete c.fx.ctx.signal;
  try {
    return await executePlan(
      c.fx.ctx,
      { goal: "settlement", task: "build_shelter", action: "buildShelter", source: "planner", reason: "qa", priority: 0.9 },
      c.store,
      c.events,
      c.runtime,
    );
  } finally {
    delete c.fx.ctx.signal;
  }
}

export type TickTrace = { i: number; action: string; ok: boolean; code?: string; stage?: string; placed?: number; total?: number; status?: string };

export async function runUntil(
  c: Citizen,
  stop: (trace: TickTrace[]) => boolean,
  maxTicks = 260,
  step: (c: Citizen) => Promise<{ plan: PlannedTask; result: Awaited<ReturnType<typeof executePlan>> }> = tick,
  onTick?: (c: Citizen, t: TickTrace) => void,
): Promise<TickTrace[]> {
  const trace: TickTrace[] = [];
  for (let i = 0; i < maxTicks; i += 1) {
    const { plan, result } = await step(c);
    const t: TickTrace = {
      i,
      action: plan.action,
      ok: result.success,
      code: result.success ? undefined : result.code,
      stage: c.runtime.project?.stage,
      placed: c.runtime.project?.placed,
      total: c.runtime.project?.total,
      status: c.runtime.project?.status,
    };
    trace.push(t);
    onTick?.(c, t);
    if (stop(trace)) break;
  }
  return trace;
}

export const isComplete = (c: Citizen): boolean => Boolean(c.store.getSettlement().shelterComplete) && c.runtime.project?.status === "COMPLETED";

// ---- independent world audit (own geometry names; production validator NOT used) ----------------------------------

export type Audit = {
  wallsOk: boolean; wallMissing: string[];
  floorOk: boolean; floorMissing: string[];
  roofOk: boolean; roofMissing: string[];
  doorLower: string | undefined; doorUpper: string | undefined; doorOk: boolean;
  torchesInShelter: string[]; chestsInShelter: string[];
  headroomOk: boolean;
  ok: boolean;
};

const PLANKS = new Set(["oak_planks", "spruce_planks", "birch_planks", "jungle_planks", "acacia_planks", "dark_oak_planks"]);

export function auditShelter(c: Citizen, origin: { x: number; y: number; z: number }, extras: string[] = ["chest", "lighting"], facing: "south" | "north" | "east" | "west" = "south"): Audit {
  const bp = getBlueprint(BASIC_SHELTER_ID)!;
  const ex = expandBlueprint(bp, resolveMaterials(bp, {}), facing, extras as never);
  const at = (b: { dx: number; dy: number; dz: number }) => {
    const p = worldPosition(origin, b.dx, b.dy, b.dz, bp.footprint, facing);
    return { p, name: c.fx.blockAtCell(p.x, p.y, p.z) };
  };
  const bad = (roles: string[], names: (n: string) => boolean) => ex.blocks.filter((b) => roles.includes(b.role) && !b.optional).map((b) => ({ b, ...at(b) })).filter((x) => !names(x.name)).map((x) => `${x.b.role}@${x.p.x},${x.p.y},${x.p.z}=${x.name}`);
  const wallMissing = bad(["wall"], (n) => PLANKS.has(n));
  const floorMissing = bad(["floor"], (n) => PLANKS.has(n));
  const roofMissing = bad(["roof"], (n) => PLANKS.has(n));
  const doors = ex.blocks.filter((b) => b.role === "door").sort((a, b) => a.dy - b.dy);
  const lower = at(doors[0]!).name;
  const upper = at(doors[1]!).name;
  const doorOk = lower.endsWith("_door") && upper.endsWith("_door");
  const torchesInShelter: string[] = [];
  const chestsInShelter: string[] = [];
  for (let dx = 0; dx < bp.footprint.width; dx += 1) for (let dz = 0; dz < bp.footprint.depth; dz += 1) for (let dy = 0; dy <= bp.footprint.wallHeight + 1; dy += 1) {
    const p = worldPosition(origin, dx, dy, dz, bp.footprint, facing);
    const n = c.fx.blockAtCell(p.x, p.y, p.z);
    if (n === "torch" || n === "wall_torch") torchesInShelter.push(`${p.x},${p.y},${p.z}`);
    if (n === "chest") chestsInShelter.push(`${p.x},${p.y},${p.z}`);
  }
  const headroomOk = ex.interiorLocal.every((cell) => {
    const feet = at({ dx: cell.dx, dy: 1, dz: cell.dz }).name;
    const head = at({ dx: cell.dx, dy: 2, dz: cell.dz }).name;
    const okFeet = feet === "air" || feet === "chest" || feet === "torch";
    const okHead = head === "air" || head === "torch";
    return okFeet && okHead;
  });
  return { wallsOk: wallMissing.length === 0, wallMissing, floorOk: floorMissing.length === 0, floorMissing, roofOk: roofMissing.length === 0, roofMissing, doorLower: lower, doorUpper: upper, doorOk, torchesInShelter, chestsInShelter, headroomOk, ok: wallMissing.length + floorMissing.length + roofMissing.length === 0 && doorOk && headroomOk };
}

/** Wood-value ledger (planks-equivalent). Exact for oak recipes used by this pipeline: log 4, planks 1, stick 1/2, table 4, door 2 (6 planks -> 3), chest 8, wooden pickaxe 4. */
const WOOD_VALUE: Record<string, number> = { oak_log: 4, oak_planks: 1, stick: 0.5, crafting_table: 4, oak_door: 2, chest: 8, wooden_pickaxe: 4 };
export function woodValueOfInventory(c: Citizen): number {
  let v = 0;
  for (const it of c.fx.bot.inventory.items()) v += (WOOD_VALUE[it.name] ?? (it.name === "torch" ? 0.125 : 0)) * it.count;
  return v;
}
export function woodValueOfPlacements(c: Citizen): number {
  let v = 0;
  for (const p of c.fx.stats.placed) {
    if (p.name === "torch") v += 0.125; // 1 stick (0.5) -> 4 torches
    else if (p.name.endsWith("_door")) v += 1; // each placed door cell: lower/upper both logged by fixture; one door item = 2 planks
    else v += WOOD_VALUE[p.name] ?? 0;
  }
  return v;
}
export const logsDug = (c: Citizen): number => c.fx.stats.digs.filter((n) => n.endsWith("_log")).length;
export const coalDug = (c: Citizen): number => c.fx.stats.digs.filter((n) => n.includes("coal")).length;

export function snapshotWorld(world: SharedCraftWorld): Map<string, string> {
  return new Map(world.blocks);
}

export const EVIDENCE = fileURLToPath(new URL("../../evidence/", import.meta.url));

/** One navigation backend that routes every call to the fixture owning `bot`, so two citizens can really run concurrently (Promise.all). */
export function useDispatchNav(citizens: Citizen[]): void {
  const pick = (bot: unknown) => {
    const c = citizens.find((x) => (x.fx.bot as unknown) === bot);
    if (!c) throw new Error("dispatch nav: unknown bot");
    return c.fx.nav as unknown as Record<string, (...a: unknown[]) => unknown>;
  };
  const route = (m: string) => (bot: unknown, ...a: unknown[]) => pick(bot)[m]!(bot, ...a);
  setNavigationBackend({
    name: "qa-dispatch-nav",
    navigateToPosition: route("navigateToPosition"),
    navigateNear: route("navigateNear"),
    navigateToInteractWithBlock: route("navigateToInteractWithBlock"),
    navigateToPlaceBlock: route("navigateToPlaceBlock"),
    followEntity: route("followEntity"),
    escapeFrom: route("escapeFrom"),
    probeReachability: route("probeReachability"),
    stop: route("stop"),
  } as never);
}

/** Close the store and reopen (then hydrate like AgentManager does) the same sqlite file with a brand-new SettlementRuntime: a process restart. The world and inventory survive (they live in the server/body). */
export function restart(c: Citizen): Citizen {
  c.store.close();
  const store = openStore(c.dbPath, c.id, c.name);
  const runtime = new SettlementRuntime();
  // AgentManager.runTick (manager.ts:489) hydrates the project from the settlement row before any citizen acts; mirror exactly that.
  const settlement = store.getSettlement();
  if (settlement.projectJson && !runtime.project && !store.hasCommunities()) {
    try { runtime.project = JSON.parse(settlement.projectJson); } catch { runtime.project = undefined; }
  }
  return { ...c, store, runtime, events: new EventBus() };
}
