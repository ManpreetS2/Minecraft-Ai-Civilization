import { fail, type ActionResult, type BodyObservation, type Vec3 } from "@civ/shared";
import {
  catalogHomeById,
  evaluateClaimHomeAction,
  WORLD_LAB_CLAIMABLE_HOMES,
} from "./available-homes.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";
import type { CivilizationStore } from "./store.js";
export { scopedHome } from "./scoped-home-binding.js";

/** Candidate knowledge comes only from this citizen's observation; claim execution verifies furnishings. */
export function observedHomeCandidates(observation: BodyObservation) {
  const position = observation.position;
  if (!position || observation.dimension?.replace(/^minecraft:/, "") !== "overworld") return [];
  return WORLD_LAB_CLAIMABLE_HOMES.filter((home) => {
    if (
      Math.hypot(
        position.x - home.origin.x,
        position.y - home.origin.y,
        position.z - home.origin.z,
      ) > 96
    )
      return false;
    const structure =
      observation.nearbyStructures?.some(
        (site) => site.id === home.id && (site.quality === "usable" || site.quality === "safe"),
      ) ?? false;
    const matches = (cell: Vec3, nameMatches: (name: string) => boolean) =>
      observation.nearbyHousingBlocks?.some(
        (block) =>
          nameMatches(block.name) &&
          Math.floor(block.position.x) === cell.x &&
          Math.floor(block.position.y) === cell.y &&
          Math.floor(block.position.z) === cell.z,
      ) ?? false;
    return (
      structure ||
      (matches(home.bed, (name) => name.endsWith("_bed")) &&
        matches(home.personalChest, (name) => name === "chest"))
    );
  });
}

/** Claim and scope the catalog home in the same transaction. */
export function claimScopedHome(
  store: CivilizationStore,
  citizenId: string | undefined,
  dimension: string | undefined,
  homeId: string | undefined,
  position: Vec3 | undefined,
): ActionResult {
  const community = citizenId && store.getCommunityDirectory().communityOf(citizenId);
  if (
    !citizenId ||
    !community ||
    !dimension ||
    dimension.replace(/^minecraft:/, "") !== "overworld"
  ) {
    return fail(
      "ACCESS_DENIED",
      "An authenticated community member in the home dimension is required",
      0,
      false,
    );
  }
  if (!homeId || !catalogHomeById(homeId))
    return fail("INVALID_ARGUMENT", "A known home must be selected", 0, false);
  communityPhysicalState(store).forCitizen(citizenId);
  const revision = store.membershipRevision(citizenId);
  return store.db
    .transaction(() => {
      const catalog = catalogHomeById(homeId)!;
      for (const [kind, cell] of [
        ["bed", catalog.bed],
        ["chest", catalog.personalChest],
      ] as const) {
        const key = physicalBlockKey("overworld", cell);
        const registered = store.db
          .prepare("SELECT kind,owner_id,community_id FROM physical_assets WHERE resource_key=?")
          .get(key) as { kind: string; owner_id: string; community_id: string } | undefined;
        if (
          registered &&
          (registered.kind !== kind ||
            registered.owner_id !== citizenId ||
            registered.community_id !== community)
        )
          return fail("CLAIM_CONFLICT", "That home is unavailable", 0, false);
      }
      const result = evaluateClaimHomeAction({ store, citizenId, homeId, position });
      // A competing claim must not disclose its owner or private home information.
      if (!result.success)
        return result.code === "CLAIM_CONFLICT"
          ? fail("CLAIM_CONFLICT", "That home is unavailable", 0, false)
          : result;
      store.db
        .prepare(
          `INSERT INTO community_home_bindings(citizen_id,home_id,community_id,membership_revision)
      VALUES (?,?,?,?) ON CONFLICT(citizen_id) DO UPDATE SET home_id=excluded.home_id,
      community_id=excluded.community_id,membership_revision=excluded.membership_revision`,
        )
        .run(citizenId, homeId, community, revision);
      return result;
    })
    .immediate();
}
