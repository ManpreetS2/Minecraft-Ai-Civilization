import { communityPhysicalState } from "./community-physical-state.js";
import type { CitizenHome } from "./home-types.js";
import type { CivilizationStore } from "./store.js";

/** Legacy home rows are not evidence of a community-scoped claim. */
export function scopedHome(
  store: CivilizationStore,
  citizenId: string | undefined,
  dimension: string | undefined,
): CitizenHome | undefined {
  if (!citizenId || !dimension || !store.isOpen()) return undefined;
  const community = store.getCommunityDirectory().communityOf(citizenId);
  if (!community) return undefined;
  communityPhysicalState(store);
  const binding = store.db
    .prepare(
      "SELECT home_id FROM community_home_bindings WHERE citizen_id=? AND community_id=? AND membership_revision=?",
    )
    .get(citizenId, community, store.membershipRevision(citizenId)) as
    { home_id: string } | undefined;
  const home = store.getCitizenHome(citizenId);
  if (
    !home ||
    home.status !== "active" ||
    home.homeId !== binding?.home_id ||
    home.dimension.replace(/^minecraft:/, "") !== dimension.replace(/^minecraft:/, "")
  )
    return undefined;
  return home;
}
