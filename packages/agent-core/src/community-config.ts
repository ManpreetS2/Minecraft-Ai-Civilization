import { parseCommunityConfig, type AppConfig, type CommunityConfigEntry } from "@civ/shared";
import { communityPhysicalState } from "./community-physical-state.js";
import type { CivilizationStore, CommunityAudit } from "./store.js";

/**
 * SEC-001: the ONLY production path that writes community membership.
 *
 * Starting membership comes from the orchestrator's own configuration (COMMUNITIES_JSON). Afterwards a citizen may
 * leave by its own choice, or join on a member's standing invitation (leaveByChoice / inviteByChoice / joinByChoice),
 * never from tool calls or HTTP input. Taking a citizen out of a listed community's memberIds still revokes it,
 * however it got back in, until the owner lists it again. An edit that newly lists a citizen, or takes it out of every
 * list, also overrides that citizen's own earlier choice; an unchanged configuration never does. Seeding is idempotent; members a listed community no longer names are revoked through the
 * audited `removeCommunityMember` path. A config entry that would move an existing member to a
 * different community is a conflict and throws before anything is written (a move needs an explicit, audited
 * `store.removeCommunityMember` by orchestrator code first).
 *
 * `community-audit-guard.test.ts` fails if any other production file calls the store's community mutators.
 */
export type CommunitySeedResult = {
  communitiesTouched: number;
  membersAdded: number;
  membersRemoved: number;
};

const AUDIT: CommunityAudit = { actor: "orchestrator-config", reason: "COMMUNITIES_JSON seed" };
const OVERRIDE_AUDIT: CommunityAudit = {
  actor: "orchestrator-config",
  reason: "a COMMUNITIES_JSON edit overrides the citizen's earlier choice",
};
const REVOKE_AUDIT: CommunityAudit = {
  actor: "orchestrator-config",
  reason: "member removed from COMMUNITIES_JSON",
};

export function applyCommunityConfig(
  store: CivilizationStore,
  config: Pick<AppConfig, "COMMUNITIES_JSON">,
  at = new Date().toISOString(),
): CommunitySeedResult {
  // All or nothing: a half-applied edit would look unchanged at the next start.
  return store.db.transaction(() => seedCommunities(store, config, at))();
}

function seedCommunities(
  store: CivilizationStore,
  config: Pick<AppConfig, "COMMUNITIES_JSON">,
  at: string,
): CommunitySeedResult {
  const entries: CommunityConfigEntry[] = parseCommunityConfig(config.COMMUNITIES_JSON);
  const directory = store.getCommunityDirectory();
  const lists = new Map(entries.map((entry) => [entry.id, new Set(entry.memberIds)]));
  // No configuration at all is not an edit; an emptied list is.
  const configured = Boolean(config.COMMUNITIES_JSON?.trim());
  const overridden = configured ? editedSinceLastSeed(store, entries) : new Set<string>();
  for (const entry of entries) {
    for (const memberId of entry.memberIds) {
      if (store.membershipChosenByCitizen(memberId)) continue;
      const current = directory.communityOf(memberId);
      // Not a conflict when this same edit takes them out of where they are now: that is a move.
      if (
        current !== undefined &&
        current !== entry.id &&
        (lists.get(current)?.has(memberId) ?? true)
      ) {
        throw new Error(
          `COMMUNITIES_JSON conflict: ${memberId} is already in community ${current}, not ${entry.id}`,
        );
      }
    }
  }
  let membersAdded = 0;
  let membersRemoved = 0;
  // Every removal before any addition, so the owner can move a citizen in one edit.
  const removed = new Set<string>();
  // The owner's newer word first: the choice no longer holds, and the citizen goes where the file now says.
  for (const citizenId of overridden) {
    const current = store.getCommunityDirectory().communityOf(citizenId);
    if (current === undefined) continue;
    if (lists.get(current)?.has(citizenId)) {
      store.confirmCommunityMember(current, citizenId, OVERRIDE_AUDIT, at);
      continue;
    }
    if (store.removeCommunityMember(current, citizenId, OVERRIDE_AUDIT, at)) membersRemoved += 1;
  }
  // A community dropped from the file is remembered as listing nobody, so naming someone there again counts.
  for (const id of recordedCommunities(store)) {
    if (configured && !lists.has(id)) forgetListed(store, id, overridden);
  }
  for (const entry of entries) {
    store.upsertCommunity(entry.id, entry.name, AUDIT, at);
    const revoked = recordListed(store, entry.id, entry.memberIds);
    // The config is the source of truth for the communities it lists: a persisted member it no longer lists loses
    // membership through the AUDITED removal path (which also flags the facts that membership authorized). One it
    // never listed, and who joined by choice, stays.
    const listed = new Set(entry.memberIds);
    for (const current of store.getCommunityDirectory().membersOf(entry.id)) {
      if (listed.has(current)) continue;
      if (store.membershipChosenByCitizen(current) && !revoked.has(current)) continue;
      if (store.removeCommunityMember(entry.id, current, REVOKE_AUDIT, at)) {
        membersRemoved += 1;
        removed.add(current);
      }
    }
  }
  for (const entry of entries) {
    for (const memberId of entry.memberIds) {
      // An explicit audited removal is a tombstone: the config seed must not silently undo it on the next start.
      // (Re-admitting is a deliberate orchestrator act: store.addCommunityMember with its own audit.)
      // Unless this edit is moving them back.
      const override = overridden.has(memberId);
      if (store.wasMemberRemoved(entry.id, memberId) && !removed.has(memberId) && !override)
        continue;
      if (store.membershipChosenByCitizen(memberId) && !override) continue;
      if (store.addCommunityMember(entry.id, memberId, AUDIT, at)) membersAdded += 1;
    }
  }
  return { communitiesTouched: entries.length, membersAdded, membersRemoved };
}

/**
 * Citizens whose latest membership change was their own choice and whom this configuration, compared with the one
 * last seeded, newly lists or has taken out of every list.
 */
function editedSinceLastSeed(
  store: CivilizationStore,
  entries: readonly CommunityConfigEntry[],
): Set<string> {
  const edited = new Set<string>();
  const before = new Map(
    recordedCommunities(store).map((id) => [id, new Set(configuredMembers(store, id).listed)]),
  );
  const listedNow = new Set(entries.flatMap((entry) => entry.memberIds));
  const current = new Set(entries.map((entry) => entry.id));
  const dropped = [...before].filter(([id, listed]) => !current.has(id) && listed.size > 0);
  for (const entry of entries) {
    // A new id with exactly the members of one that went away is a rename, not a new listing.
    const renamed =
      !before.has(entry.id) &&
      dropped.some(
        ([, listed]) =>
          listed.size === entry.memberIds.length && entry.memberIds.every((id) => listed.has(id)),
      );
    if (renamed) continue;
    for (const id of entry.memberIds) if (!before.get(entry.id)?.has(id)) edited.add(id);
  }
  for (const listed of before.values()) {
    for (const id of listed) if (!listedNow.has(id)) edited.add(id);
  }
  return new Set([...edited].filter((id) => store.membershipChosenByCitizen(id)));
}

function recordedCommunities(store: CivilizationStore): string[] {
  const rows = store.db
    .prepare("SELECT key FROM sim_meta WHERE key LIKE 'configured_members:%'")
    .all() as Array<{ key: string }>;
  return rows.map((row) => row.key.slice("configured_members:".length));
}

type ConfiguredMembers = { listed: string[]; revoked: string[] };

function configuredMembers(store: CivilizationStore, communityId: string): ConfiguredMembers {
  const row = store.db
    .prepare("SELECT value FROM sim_meta WHERE key = ?")
    .get(`configured_members:${communityId}`) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as ConfiguredMembers) : { listed: [], revoked: [] };
}

/** A community gone from the file lists nobody. Only those the edit actually took out are barred from it. */
function forgetListed(
  store: CivilizationStore,
  communityId: string,
  overridden: ReadonlySet<string>,
): void {
  const before = configuredMembers(store, communityId);
  const out = before.listed.filter((id) => overridden.has(id));
  saveConfigured(store, communityId, { listed: [], revoked: [...before.revoked, ...out] });
}

function saveConfigured(
  store: CivilizationStore,
  communityId: string,
  value: ConfiguredMembers,
): void {
  store.db
    .prepare("INSERT OR REPLACE INTO sim_meta(key, value) VALUES (?, ?)")
    .run(`configured_members:${communityId}`, JSON.stringify(value));
}

/** Remember what the owner listed, so that taking a name out is seen as a removal. Returns the removed names. */
function recordListed(
  store: CivilizationStore,
  communityId: string,
  listed: readonly string[],
): Set<string> {
  const before = configuredMembers(store, communityId);
  const revoked = new Set([...before.revoked, ...before.listed]);
  for (const id of listed) revoked.delete(id);
  saveConfigured(store, communityId, { listed: [...listed], revoked: [...revoked] });
  return revoked;
}

const CHOSE_TO_LEAVE: CommunityAudit = {
  actor: "citizen-choice",
  reason: "citizen chose to leave",
};
const CHOSE_TO_JOIN: CommunityAudit = { actor: "citizen-choice", reason: "citizen chose to join" };

/** The acting citizen leaves its community, and loses the access that membership and its members had given it. */
export function leaveByChoice(store: CivilizationStore, citizenId: string): string | undefined {
  const communityId = store.getCommunityDirectory().communityOf(citizenId);
  if (!communityId) return undefined;
  communityPhysicalState(store).forCitizen(citizenId).releaseWork();
  store.db
    .prepare(
      `DELETE FROM physical_asset_grants WHERE citizen_id = ? AND resource_key IN
       (SELECT resource_key FROM physical_assets WHERE community_id = ?)`,
    )
    .run(citizenId, communityId);
  store.removeCommunityMember(communityId, citizenId, CHOSE_TO_LEAVE);
  return communityId;
}

export const INVITATION_MS = 10 * 60_000;

function invitations(store: CivilizationStore) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS community_invitations (
    invitee_id TEXT NOT NULL, inviter_id TEXT NOT NULL, community_id TEXT NOT NULL,
    inviter_revision INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (invitee_id, inviter_id))`);
  return store.db;
}

/** A member invites one other citizen. The caller must have established that the member chose this and sees them. */
export function inviteByChoice(
  store: CivilizationStore,
  inviterId: string,
  inviteeId: string,
): string | undefined {
  const directory = store.getCommunityDirectory();
  const communityId = directory.communityOf(inviterId);
  if (!communityId || directory.communityOf(inviteeId) === communityId) return undefined;
  invitations(store)
    .prepare("INSERT OR REPLACE INTO community_invitations VALUES (?,?,?,?,?)")
    .run(
      inviteeId,
      inviterId,
      communityId,
      store.membershipRevision(inviterId),
      Date.now() + INVITATION_MS,
    );
  return communityId;
}

/** A dead member's invitations do not outlive it. */
export function lapseInvitations(store: CivilizationStore, inviterId: string): void {
  invitations(store)
    .prepare("DELETE FROM community_invitations WHERE inviter_id = ?")
    .run(inviterId);
}

export type Invitation = { inviterId: string; communityId: string; expiresAt: number };

/** Invitations this citizen could accept now: unexpired, from someone still a member, and not barred by the owner. */
export function standingInvitations(store: CivilizationStore, inviteeId: string): Invitation[] {
  const rows = invitations(store)
    .prepare(
      `SELECT inviter_id, community_id, inviter_revision, expires_at FROM community_invitations
       WHERE invitee_id = ? AND expires_at > ? ORDER BY expires_at`,
    )
    .all(inviteeId, Date.now()) as Array<{
    inviter_id: string;
    community_id: string;
    inviter_revision: number;
    expires_at: number;
  }>;
  return rows
    .filter(
      (row) =>
        store.membershipRevision(row.inviter_id) === row.inviter_revision &&
        !configuredMembers(store, row.community_id).revoked.includes(inviteeId),
    )
    .map((row) => ({
      inviterId: row.inviter_id,
      communityId: row.community_id,
      expiresAt: row.expires_at,
    }));
}

/** The acting citizen accepts a standing invitation. Returns the community joined, if there was one to accept. */
export function joinByChoice(
  store: CivilizationStore,
  citizenId: string,
  inviterId: string,
): string | undefined {
  if (store.getCommunityDirectory().communityOf(citizenId)) return undefined;
  const invitation = standingInvitations(store, citizenId).find(
    (entry) => entry.inviterId === inviterId,
  );
  if (!invitation) return undefined;
  store.addCommunityMember(invitation.communityId, citizenId, CHOSE_TO_JOIN);
  invitations(store)
    .prepare("DELETE FROM community_invitations WHERE invitee_id = ? AND community_id = ?")
    .run(citizenId, invitation.communityId);
  return invitation.communityId;
}

const seeded = new WeakMap<CivilizationStore, string>();

/**
 * Seed once per (store, config) from buildCitizenContextPack so the directory exists whenever bulletins are
 * built, without any manager.ts change. A bad or conflicting config is logged and the existing directory is left
 * as it is (fail closed: unknown audiences reach nobody).
 */
export function seedCommunitiesOnce(
  store: CivilizationStore,
  config: Pick<AppConfig, "COMMUNITIES_JSON">,
): void {
  const key = config.COMMUNITIES_JSON ?? "";
  if (seeded.get(store) === key) return;
  seeded.set(store, key);
  try {
    applyCommunityConfig(store, config);
  } catch (error) {
    console.error(
      `[communities] ignoring COMMUNITIES_JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
