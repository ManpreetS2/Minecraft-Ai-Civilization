/**
 * What the Paper smoke fixture (scripts/smoke) needs so that its citizens take the same path as in the demos.
 * It lives here so that it is typechecked and tested offline. Not used by production code.
 */
import type { BodyObservation, Vec3 } from "@civ/shared";
import {
  blockMatchesPlan,
  concreteBlock,
  expandBlueprint,
  getBlueprint,
  worldPosition,
} from "@civ/minecraft-knowledge";
import { communityPhysicalState } from "../community-physical-state.js";
import { planCitizen, type PlannedTask } from "../planner.js";
import type { SettlementProject } from "../projects.js";
import { CivilizationStore } from "../store.js";

/**
 * A store set up as the solo demo's: known citizens, no communities, things owned by whoever placed them. Without the
 * last one the executor takes the old shared-settlement path, which no demo uses.
 */
export function openSmokeStore(path: string, names: readonly string[]): CivilizationStore {
  const store = new CivilizationStore(path);
  store.enablePrivateOwnership();
  for (const name of names)
    store.upsertCitizen({
      id: smokeCitizenId(name),
      name,
      minecraftUsername: name,
      createdAt: new Date().toISOString(),
      status: "online",
    });
  return store;
}

export const smokeCitizenId = (name: string): string => `citizen_${name.toLowerCase()}`;

/**
 * What the demo would do next for a citizen whose model chose `goal`: that goal's action, or a safety reflex (flee, eat)
 * when the body needs one first. `source` is "llm" only for the choice itself. Without a goal nothing was chosen.
 */
export function planSmokeChoice(
  store: CivilizationStore,
  citizenId: string,
  observation: BodyObservation,
  goal?: string,
  item?: string,
): PlannedTask {
  return planCitizen({
    citizenId,
    observation,
    settlement: store.getSettlement(),
    assignedNeeds: [],
    modelDriven: true,
    ...(goal ? { llmGoal: goal, llmReason: "CONTROLLED FIXTURE: Paper smoke test" } : {}),
    ...(item ? { llmTargetResource: item } : {}),
  });
}

export type ShelterCheck = {
  /** The citizen's own recorded site; null when its project has none. */
  origin: Vec3 | null;
  /** "scoped" only for a project in the citizen's own records, with nothing in the shared settlement. */
  builder: "scoped" | "legacy" | "none";
  status?: string;
  expected: number;
  match: number;
  /** Up to 15 cells that differ. */
  sampleMissing: string[];
};

/** Compare the world with the shelter this citizen's own project planned, cell by cell. */
export function checkOwnShelter(
  store: CivilizationStore,
  citizenId: string,
  blockAt: (cell: Vec3) => string | undefined,
): ShelterCheck {
  const settlement = store.getSettlement();
  const legacy = Boolean(settlement.projectJson || settlement.origin);
  const none: ShelterCheck = {
    origin: null,
    builder: legacy ? "legacy" : "none",
    expected: 0,
    match: 0,
    sampleMissing: [],
  };
  const saved = communityPhysicalState(store).forCitizen(citizenId).loadConstructionProject();
  if (!saved) return none;
  const { site, session, status } = JSON.parse(saved) as SettlementProject;
  const blueprint = session && getBlueprint(session.blueprintId);
  if (!site || !session || !blueprint) return { ...none, status };
  const planned = expandBlueprint(blueprint, session.materials, session.facing, session.extras);
  // The upper half of the door is a cell of its own in the world, so it is checked too.
  const cells = planned.blocks.filter((block) => block.stage !== "FOUNDATION");
  const missing: string[] = [];
  for (const block of cells) {
    const { dx, dy, dz } = block;
    const cell = worldPosition(site, dx, dy, dz, blueprint.footprint, session.facing);
    const actual = blockAt(cell);
    if (!blockMatchesPlan(block, actual, session.materials))
      missing.push(
        `${concreteBlock(block, session.materials)}@${cell.x},${cell.y},${cell.z}=${actual ?? "not loaded"}`,
      );
  }
  return {
    origin: site,
    builder: legacy ? "legacy" : "scoped",
    status,
    expected: cells.length,
    match: cells.length - missing.length,
    sampleMissing: missing.slice(0, 15),
  };
}
