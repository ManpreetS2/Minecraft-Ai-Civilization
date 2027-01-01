import { UNAFFILIATED_PREFIX, type SettlementState, type Vec3 } from "@civ/shared";
import type Database from "better-sqlite3";
import type { CivilizationStore } from "./store.js";

const MIGRATION = "community-physical-v1";

/** Additive migration: legacy ownership is unknown, so no legacy resources are assigned. */
export function physicalMigrationReport(db: Database.Database) {
  return {
    migration: MIGRATION,
    legacyDisposition: "preserve-unassigned" as const,
    legacySettlementIds: (
      db.prepare("SELECT id FROM settlement ORDER BY id").all() as Array<{ id: string }>
    ).map((r) => r.id),
    legacyHomeCount: (db.prepare("SELECT count(*) AS n FROM homes").get() as { n: number }).n,
  };
}

export function migratePhysicalState(db: Database.Database): void {
  db.transaction(() => {
    // Older files let only a community have a state, which refuses a citizen with none. No run writes this table yet,
    // so it is empty there and can be made again; one with rows is left as it is.
    if (
      (db.pragma("foreign_key_list(community_physical_state)") as unknown[]).length > 0 &&
      !db.prepare("SELECT 1 FROM community_physical_state").get()
    )
      db.exec("DROP TABLE community_physical_state");
    db.exec(`
      CREATE TABLE IF NOT EXISTS community_physical_state (
        community_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        state_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS citizen_construction_projects (
        citizen_id TEXT NOT NULL, community_id TEXT NOT NULL, project_json TEXT NOT NULL,
        PRIMARY KEY(citizen_id, community_id)
      );
      CREATE TABLE IF NOT EXISTS physical_resource_holds (
        id TEXT PRIMARY KEY, community_id TEXT NOT NULL, citizen_id TEXT NOT NULL,
        item TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0), expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS physical_world_claims (
        resource_key TEXT PRIMARY KEY, citizen_id TEXT NOT NULL, community_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS physical_assets (
        resource_key TEXT PRIMARY KEY, kind TEXT NOT NULL, community_id TEXT NOT NULL,
        owner_id TEXT NOT NULL, position_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS physical_asset_grants (
        resource_key TEXT NOT NULL REFERENCES physical_assets(resource_key), citizen_id TEXT NOT NULL,
        PRIMARY KEY(resource_key,citizen_id)
      );
      CREATE TABLE IF NOT EXISTS physical_missing_assets (
        resource_key TEXT NOT NULL, citizen_id TEXT NOT NULL,
        PRIMARY KEY(resource_key,citizen_id)
      );
      CREATE TABLE IF NOT EXISTS physical_chest_contents (
        resource_key TEXT NOT NULL, citizen_id TEXT NOT NULL, contents_json TEXT NOT NULL,
        PRIMARY KEY(resource_key,citizen_id)
      );
      CREATE TABLE IF NOT EXISTS community_building_projects (
        citizen_id TEXT NOT NULL, community_id TEXT NOT NULL, project_json TEXT NOT NULL,
        PRIMARY KEY(citizen_id, community_id)
      );
      CREATE TABLE IF NOT EXISTS community_building_chests (
        resource_key TEXT PRIMARY KEY, community_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS community_home_bindings (
        citizen_id TEXT PRIMARY KEY, home_id TEXT NOT NULL, community_id TEXT NOT NULL,
        membership_revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS physical_state_audit (
        seq INTEGER PRIMARY KEY, at TEXT NOT NULL, citizen_id TEXT NOT NULL,
        community_id TEXT NOT NULL, action TEXT NOT NULL, record_id TEXT NOT NULL
      );
    `);
    // Validate existing table contracts before committing any DDL or migration marker.
    db.prepare(
      "SELECT community_id,revision,state_json,updated_by,updated_at FROM community_physical_state LIMIT 0",
    ).all();
    db.prepare(
      "SELECT id,community_id,citizen_id,item,quantity,expires_at FROM physical_resource_holds LIMIT 0",
    ).all();
    db.prepare(
      "SELECT resource_key,citizen_id,community_id,expires_at FROM physical_world_claims LIMIT 0",
    ).all();
    db.prepare(
      "SELECT resource_key,kind,community_id,owner_id,position_json FROM physical_assets LIMIT 0",
    ).all();
    db.prepare("SELECT resource_key,citizen_id FROM physical_asset_grants LIMIT 0").all();
    db.prepare(
      "SELECT citizen_id,home_id,community_id,membership_revision FROM community_home_bindings LIMIT 0",
    ).all();
    db.prepare(
      "SELECT seq,at,citizen_id,community_id,action,record_id FROM physical_state_audit LIMIT 0",
    ).all();
    db.prepare("INSERT OR IGNORE INTO sim_meta(key,value) VALUES (?,?)").run(MIGRATION, "1");
  }).immediate();
}

/**
 * Whose things a citizen's own work belongs to: its community, or, with none, a scope only it can use. So leaving costs
 * what belonged to the community, never the ability to gather, craft, farm and build. "unaffiliated:" ids are never
 * communities, and nobody else is ever in one.
 */
export function physicalScopeOf(store: CivilizationStore, citizenId: string): string {
  return (
    store.getCommunityDirectory().communityOf(citizenId) ?? `${UNAFFILIATED_PREFIX}${citizenId}`
  );
}

export type PhysicalSnapshot = { revision: number; state: SettlementState };
export type PhysicalAssetKind =
  "home" | "bed" | "chest" | "crafting_table" | "furnace" | "farm" | "shore" | "ore";
export type PhysicalAsset = {
  key: string;
  kind: PhysicalAssetKind;
  ownerId: string;
  position: Vec3;
  /** The chest of a building made for the citizen's group: members share it, its builder too. */
  groupOnly?: true;
};

/** This key arbitrates real world contention across communities, not community metadata visibility. */
export function physicalBlockKey(dimension: string, pos: Vec3): string {
  if (!dimension.trim() || ![pos.x, pos.y, pos.z].every(Number.isFinite))
    throw new Error("invalid world position");
  return JSON.stringify([dimension, Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)]);
}

/** Drop the group mark from a cell, whoever placed the chest there. Safe on a database without the table. */
export function unshareChest(store: CivilizationStore, dimension: string, position: Vec3): void {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='community_building_chests'").get())
    return;
  const key = physicalBlockKey(dimension.replace(/^minecraft:/, ""), position);
  store.db.prepare("DELETE FROM community_building_chests WHERE resource_key=?").run(key);
}

function emptyState(communityId: string): SettlementState {
  return {
    id: communityId,
    name: communityId,
    food: 0,
    wood: 0,
    stone: 0,
    beds: 0,
    housingCapacity: 0,
    tools: 0,
    shelterComplete: false,
    storageContents: {},
    workstations: { craftingTables: [], chests: [], furnaces: [] },
    needs: [],
  };
}

/**
 * Trusted runtime API, never a model/tool endpoint. Caller identity is bound by the orchestrator.
 * State represents last verified observations, not an authoritative shared Minecraft inventory.
 * Every physical use still requires live adapter verification. No legacy data is imported.
 */
export class CommunityPhysicalState {
  constructor(private readonly store: CivilizationStore) {
    migratePhysicalState(store.db);
  }

  forCitizen(citizenId: string): CitizenPhysicalState {
    if (!this.store.getCitizen(citizenId)) throw new Error("a known citizen is required");
    const communityId = physicalScopeOf(this.store, citizenId);
    return new CitizenPhysicalState(
      this.store,
      citizenId,
      communityId,
      this.store.membershipRevision(citizenId),
    );
  }
}

export class CitizenPhysicalState {
  constructor(
    private readonly store: CivilizationStore,
    private readonly citizenId: string,
    private readonly communityId: string,
    private readonly membershipRevision: number,
  ) {}

  private authorized(): void {
    if (
      physicalScopeOf(this.store, this.citizenId) !== this.communityId ||
      this.store.membershipRevision(this.citizenId) !== this.membershipRevision
    ) {
      throw new Error("community affiliation changed; cancel old work and rebind");
    }
  }

  private audit(action: string, recordId: string): void {
    this.store.db
      .prepare(
        "INSERT INTO physical_state_audit(at,citizen_id,community_id,action,record_id) VALUES (?,?,?,?,?)",
      )
      .run(new Date().toISOString(), this.citizenId, this.communityId, action, recordId);
  }

  private transaction<T>(run: () => T): T {
    return this.store.db
      .transaction(() => {
        this.authorized();
        return run();
      })
      .immediate();
  }

  read(): PhysicalSnapshot {
    return this.transaction(() => {
      const row = this.store.db
        .prepare("SELECT revision,state_json FROM community_physical_state WHERE community_id=?")
        .get(this.communityId) as { revision: number; state_json: string } | undefined;
      return row
        ? { revision: row.revision, state: JSON.parse(row.state_json) as SettlementState }
        : { revision: 0, state: emptyState(this.communityId) };
    });
  }

  /**
   * A building for the group has a table of its own. Being in it is the whole record that a building is the group's, and
   * only the citizen's choice to start one writes there: no personal or earlier project can turn into one.
   */
  loadConstructionProject(forGroup = false): string | undefined {
    return this.transaction(() => {
      const row = this.store.db
        .prepare(
          `SELECT project_json FROM ${projectTable(forGroup)} WHERE citizen_id=? AND community_id=?`,
        )
        .get(this.citizenId, this.communityId) as { project_json: string } | undefined;
      return row?.project_json;
    });
  }

  saveConstructionProject(projectJson: string, forGroup = false): void {
    this.transaction(() => {
      if (forGroup && !this.isMember()) throw new Error("only a member can build for a community");
      this.store.db
        .prepare(
          `INSERT INTO ${projectTable(forGroup)}(citizen_id,community_id,project_json)
        VALUES (?,?,?) ON CONFLICT(citizen_id,community_id) DO UPDATE SET project_json=excluded.project_json`,
        )
        .run(this.citizenId, this.communityId, projectJson);
      this.audit(
        forGroup ? "save_community_building" : "save_construction_project",
        this.citizenId,
      );
    });
  }

  /** Compare-and-swap prevents stale planner observations overwriting another body's verified update. */
  save(snapshot: PhysicalSnapshot): boolean {
    return this.transaction(() => {
      if (snapshot.state.id !== this.communityId) throw new Error("foreign settlement state");
      if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0)
        throw new Error("invalid revision");
      for (const value of [
        snapshot.state.food,
        snapshot.state.wood,
        snapshot.state.stone,
        snapshot.state.beds,
        snapshot.state.tools,
        snapshot.state.housingCapacity,
        ...Object.values(snapshot.state.storageContents ?? {}),
      ]) {
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid physical count");
      }
      const result = this.store.db
        .prepare(
          `INSERT INTO community_physical_state(community_id,revision,state_json,updated_by,updated_at)
        VALUES (@community,1,@state,@actor,@at) ON CONFLICT(community_id) DO UPDATE SET
        revision=revision+1,state_json=@state,updated_by=@actor,updated_at=@at WHERE revision=@revision`,
        )
        .run({
          community: this.communityId,
          state: JSON.stringify(snapshot.state),
          actor: this.citizenId,
          at: new Date().toISOString(),
          revision: snapshot.revision,
        });
      // An absent row may only be created from the initial revision.
      if (result.changes && snapshot.revision > 0) {
        const actual = this.store.db
          .prepare("SELECT revision FROM community_physical_state WHERE community_id=?")
          .get(this.communityId) as { revision: number };
        if (actual.revision !== snapshot.revision + 1) throw new Error("stale initial revision");
      }
      if (result.changes) this.audit("save_observed_state", snapshot.state.id);
      return result.changes === 1;
    });
  }

  reserve(item: string, quantity: number, ttlMs = 180_000, now = Date.now()): string | undefined {
    if (
      !item.trim() ||
      !Number.isSafeInteger(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(now) ||
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0
    ) {
      throw new Error("invalid reservation");
    }
    return this.transaction(() => {
      this.expire(now);
      const contents = this.read().state.storageContents ?? {};
      const physical = Object.hasOwn(contents, item) ? contents[item]! : 0;
      const held = (
        this.store.db
          .prepare(
            "SELECT COALESCE(SUM(quantity),0) AS n FROM physical_resource_holds WHERE community_id=? AND item=?",
          )
          .get(this.communityId, item) as { n: number }
      ).n;
      if (held + quantity > physical) return undefined;
      const id = crypto.randomUUID();
      this.store.db
        .prepare("INSERT INTO physical_resource_holds VALUES (?,?,?,?,?,?)")
        .run(id, this.communityId, this.citizenId, item, quantity, now + ttlMs);
      this.audit("reserve", id);
      return id;
    });
  }

  releaseReservation(id: string): boolean {
    return this.transaction(() => {
      const result = this.store.db
        .prepare(
          "DELETE FROM physical_resource_holds WHERE id=? AND citizen_id=? AND community_id=?",
        )
        .run(id, this.citizenId, this.communityId);
      if (result.changes) this.audit("release_reservation", id);
      return result.changes === 1;
    });
  }

  /** Internal reservation is a social scheduling rule; it never changes any world blocks. */
  claimBlock(dimension: string, position: Vec3, ttlMs = 90_000, now = Date.now()): boolean {
    const key = physicalBlockKey(dimension, position);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(now))
      throw new Error("invalid claim expiry");
    return this.transaction(() => {
      this.expire(now);
      const result = this.store.db
        .prepare(
          `INSERT INTO physical_world_claims VALUES (?,?,?,?) ON CONFLICT(resource_key)
        DO UPDATE SET expires_at=excluded.expires_at WHERE citizen_id=excluded.citizen_id AND community_id=excluded.community_id`,
        )
        .run(key, this.citizenId, this.communityId, now + ttlMs);
      if (result.changes) this.audit("claim_block", key);
      return result.changes === 1;
    });
  }

  releaseBlock(dimension: string, position: Vec3): boolean {
    return this.transaction(() => {
      const key = physicalBlockKey(dimension, position);
      const result = this.store.db
        .prepare(
          "DELETE FROM physical_world_claims WHERE resource_key=? AND citizen_id=? AND community_id=?",
        )
        .run(key, this.citizenId, this.communityId);
      if (result.changes) this.audit("release_block", key);
      return result.changes === 1;
    });
  }

  private isMember(): boolean {
    return this.store.getCommunityDirectory().communityOf(this.citizenId) === this.communityId;
  }

  /**
   * Register only after adapter observation. Knowledge does not imply permission to open someone's chest. `forGroup` is
   * for the chest just placed in a building for the group, which is never recorded as a personal one first.
   */
  registerAsset(
    kind: PhysicalAssetKind,
    dimension: string,
    position: Vec3,
    forGroup = false,
  ): boolean {
    const key = physicalBlockKey(dimension, position);
    const changed = this.transaction(() => {
      if (
        dimension.replace(/^minecraft:/, "") === "overworld" &&
        (kind === "bed" || kind === "chest")
      ) {
        const homeOwner =
          kind === "bed"
            ? this.store.bedClaimOwner(position)
            : this.store.personalChestOwner(position);
        if (homeOwner) {
          const binding = this.store.db
            .prepare("SELECT community_id FROM community_home_bindings WHERE citizen_id=?")
            .get(homeOwner) as { community_id: string } | undefined;
          if (homeOwner !== this.citizenId || binding?.community_id !== this.communityId)
            return false;
        }
      }
      const result = this.store.db
        .prepare("INSERT OR IGNORE INTO physical_assets VALUES (?,?,?,?,?)")
        .run(key, kind, this.communityId, this.citizenId, JSON.stringify(position));
      this.setMissing(key, false);
      if (result.changes) this.audit("register_asset", key);
      if (result.changes && forGroup) this.shareWithGroup(key);
      return result.changes === 1;
    });
    if (changed) this.store.notifyPhysicalAssetChange(key);
    return changed;
  }

  grantAsset(key: string, recipientId: string): boolean {
    return this.transaction(() => {
      const asset = this.store.db
        .prepare("SELECT owner_id FROM physical_assets WHERE resource_key=? AND community_id=?")
        .get(key, this.communityId) as { owner_id: string } | undefined;
      if (asset?.owner_id !== this.citizenId || !this.store.getCitizen(recipientId)) return false;
      this.store.db
        .prepare("INSERT OR IGNORE INTO physical_asset_grants VALUES (?,?)")
        .run(key, recipientId);
      this.audit("grant_asset", JSON.stringify([key, recipientId]));
      return true;
    });
  }

  /** What it placed belongs to the scope it was in then, but its own chest stays with it; a home's does not. */
  accessibleAssets(): PhysicalAsset[] {
    return this.transaction(() => {
      const rows = this.store.db
        .prepare(
          `SELECT a.*, (a.community_id<>? AND NOT EXISTS(SELECT 1 FROM physical_asset_grants h
          WHERE h.resource_key=a.resource_key AND h.citizen_id=?)) AS moved FROM physical_assets a WHERE
        (a.owner_id=? AND (a.community_id=? OR (a.kind='chest' AND NOT EXISTS(
          SELECT 1 FROM community_building_chests b WHERE b.resource_key=a.resource_key)))) OR EXISTS(SELECT 1 FROM physical_asset_grants g WHERE g.resource_key=a.resource_key AND g.citizen_id=?)`,
        )
        .all(
          this.communityId,
          this.citizenId,
          this.citizenId,
          this.communityId,
          this.citizenId,
        ) as Array<{
        resource_key: string;
        kind: PhysicalAssetKind;
        owner_id: string;
        position_json: string;
        moved: number;
      }>;
      return rows
        .map((r) => ({
          key: r.resource_key,
          kind: r.kind,
          ownerId: r.owner_id,
          position: JSON.parse(r.position_json) as Vec3,
          moved: r.moved === 1,
        }))
        .filter(({ moved, position }) => !moved || !this.belongsToAHome(position))
        .map(({ moved: _moved, ...asset }) => asset);
    });
  }

  /** Whoever claimed the home, and whether or not they still live there: its chest goes with the home. */
  private belongsToAHome({ x, y, z }: Vec3): boolean {
    return Boolean(
      this.store.db
        .prepare(
          `SELECT 1 FROM home_memberships WHERE personal_chest_x=@x AND personal_chest_y=@y AND personal_chest_z=@z
           UNION SELECT 1 FROM homes WHERE household_chest_x=@x AND household_chest_y=@y AND household_chest_z=@z`,
        )
        .get({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }),
    );
  }

  /** What this citizen has found gone. It is what it believes, not ownership: the record itself stays. */
  missingAssets(): Set<string> {
    return this.transaction(() => {
      const rows = this.store.db
        .prepare("SELECT resource_key AS key FROM physical_missing_assets WHERE citizen_id=?")
        .all(this.citizenId) as Array<{ key: string }>;
      return new Set(rows.map((row) => row.key));
    });
  }

  noteMissing(key: string, missing: boolean): void {
    this.transaction(() => this.setMissing(key, missing));
  }

  private setMissing(key: string, missing: boolean): void {
    this.store.db
      .prepare(
        missing
          ? "INSERT OR IGNORE INTO physical_missing_assets VALUES (?,?)"
          : "DELETE FROM physical_missing_assets WHERE resource_key=? AND citizen_id=?",
      )
      .run(key, this.citizenId);
    // Another chest put on the same spot later is not the one it looked into.
    if (missing)
      this.store.db
        .prepare("DELETE FROM physical_chest_contents WHERE resource_key=? AND citizen_id=?")
        .run(key, this.citizenId);
  }

  /** What this citizen last saw in a chest. It is a memory: others may have used the chest since. */
  noteChestContents(key: string, contents: Record<string, number>): void {
    this.transaction(() =>
      this.store.db
        .prepare("INSERT OR REPLACE INTO physical_chest_contents VALUES (?,?,?)")
        .run(key, this.citizenId, JSON.stringify(contents)),
    );
  }

  /** Undefined for a chest it has never looked into. */
  chestContents(key: string): Record<string, number> | undefined {
    return this.transaction(() => {
      const row = this.store.db
        .prepare(
          "SELECT contents_json AS json FROM physical_chest_contents WHERE resource_key=? AND citizen_id=?",
        )
        .get(key, this.citizenId) as { json: string } | undefined;
      return row && (JSON.parse(row.json) as Record<string, number>);
    });
  }

  /**
   * For a citizen that stopped being a member just as it placed the chest of the building it had started for its group:
   * the chest goes to that group, not to the citizen. The one write that a lost membership does not stop.
   */
  keepForGroup(dimension: string, position: Vec3): void {
    const key = physicalBlockKey(dimension, position);
    const { db } = this.store;
    const kept = db
      .transaction(() => {
        const started = db
          .prepare(
            "SELECT 1 FROM community_building_projects WHERE citizen_id=? AND community_id=?",
          )
          .get(this.citizenId, this.communityId);
        if (!started || this.store.personalChestOwner(position)) return false;
        const added = db
          .prepare("INSERT OR IGNORE INTO physical_assets VALUES (?,'chest',?,?,?)")
          .run(key, this.communityId, this.citizenId, JSON.stringify(position));
        if (!added.changes) return false;
        db.prepare("INSERT OR IGNORE INTO community_building_chests VALUES (?,?)").run(
          key,
          this.communityId,
        );
        this.audit("share_chest", key);
        return true;
      })
      .immediate();
    if (kept) this.store.notifyPhysicalAssetChange(key);
  }

  /** The placer marks a chest it placed in a building made for its group. */
  shareWithGroup(key: string): boolean {
    return this.transaction(() => {
      const asset = this.store.db
        .prepare(
          `SELECT a.position_json FROM physical_assets a
           JOIN community_members m ON m.citizen_id=a.owner_id AND m.community_id=a.community_id
           WHERE a.resource_key=? AND a.kind='chest' AND a.owner_id=? AND a.community_id=?`,
        )
        .get(key, this.citizenId, this.communityId) as { position_json: string } | undefined;
      if (!asset || this.store.personalChestOwner(JSON.parse(asset.position_json) as Vec3))
        return false;
      this.store.db
        .prepare("INSERT OR IGNORE INTO community_building_chests VALUES (?,?)")
        .run(key, this.communityId);
      this.audit("share_chest", key);
      return true;
    });
  }

  /**
   * Chests this citizen may open: its own and those granted to it, then those of its current group's buildings, also
   * once the one who placed them has left. Use only: digging, replacing, granting and abandoning stay with the owner.
   */
  usableChests(): PhysicalAsset[] {
    return this.transaction(() => {
      const marked = this.store.db.prepare(
        "SELECT 1 FROM community_building_chests WHERE resource_key=? AND community_id=?",
      );
      const own = this.accessibleAssets()
        .filter((asset) => asset.kind === "chest")
        .map((asset) =>
          marked.get(asset.key, this.communityId) ? { ...asset, groupOnly: true as const } : asset,
        );
      const rows = this.store.db
        .prepare(
          `SELECT a.resource_key, a.owner_id, a.position_json FROM physical_assets a
           JOIN community_building_chests g ON g.resource_key=a.resource_key AND g.community_id=a.community_id
           WHERE a.kind='chest' AND a.community_id=? AND a.owner_id<>?`,
        )
        .all(this.communityId, this.citizenId) as Array<{
        resource_key: string;
        owner_id: string;
        position_json: string;
      }>;
      const have = new Set(own.map((asset) => asset.key));
      const shared = rows
        .map((row) => ({
          key: row.resource_key,
          kind: "chest" as const,
          ownerId: row.owner_id,
          position: JSON.parse(row.position_json) as Vec3,
          groupOnly: true as const,
        }))
        .filter((asset) => !have.has(asset.key) && !this.store.personalChestOwner(asset.position));
      const usable = new Set([...have, ...shared.map((asset) => asset.key)]);
      return [...own, ...shared.filter((asset) => !this.besidePrivateChest(asset, usable))];
    });
  }

  /** Minecraft can join two chests side by side into one, which would open the private one as well. */
  private besidePrivateChest(chest: PhysicalAsset, usable: ReadonlySet<string>): boolean {
    const [dimension] = JSON.parse(chest.key) as [string];
    const registered = this.store.db.prepare(
      "SELECT 1 FROM physical_assets WHERE resource_key=? AND kind='chest'",
    );
    const { x, y, z } = chest.position;
    return [
      { x: x + 1, y, z },
      { x: x - 1, y, z },
      { x, y, z: z + 1 },
      { x, y, z: z - 1 },
    ].some((cell) => {
      const key = physicalBlockKey(dimension, cell);
      const homeOwner = this.store.personalChestOwner(cell);
      if (homeOwner && homeOwner !== this.citizenId) return true;
      return !usable.has(key) && Boolean(registered.get(key));
    });
  }

  /** Owner may abandon a bed/home/workstation; prior ownership remains in the audit. */
  abandonAsset(key: string): boolean {
    const changed = this.transaction(() => {
      const asset = this.store.db
        .prepare(
          "SELECT kind FROM physical_assets WHERE resource_key=? AND owner_id=? AND community_id=?",
        )
        .get(key, this.citizenId, this.communityId) as { kind: PhysicalAssetKind } | undefined;
      if (!asset) return false;
      this.store.db.prepare("DELETE FROM physical_asset_grants WHERE resource_key=?").run(key);
      this.store.db.prepare("DELETE FROM community_building_chests WHERE resource_key=?").run(key);
      this.store.db
        .prepare(
          "DELETE FROM physical_assets WHERE resource_key=? AND owner_id=? AND community_id=?",
        )
        .run(key, this.citizenId, this.communityId);
      this.audit(`abandon_asset:${asset.kind}`, key);
      return true;
    });
    if (changed) this.store.notifyPhysicalAssetChange(key);
    return changed;
  }

  revokeAsset(key: string, recipientId: string): boolean {
    const changed = this.transaction(() => {
      const result = this.store.db
        .prepare(
          `DELETE FROM physical_asset_grants WHERE resource_key=? AND citizen_id=?
        AND EXISTS(SELECT 1 FROM physical_assets a WHERE a.resource_key=? AND a.owner_id=? AND a.community_id=?)`,
        )
        .run(key, recipientId, key, this.citizenId, this.communityId);
      if (result.changes) this.audit("revoke_asset", JSON.stringify([key, recipientId]));
      return result.changes === 1;
    });
    if (changed) this.store.notifyPhysicalAssetChange(key);
    return changed;
  }

  /** Death/disconnect/cancellation cleanup requires the same bound citizen, never an arbitrary owner id. */
  releaseWork(): void {
    this.transaction(() => {
      this.store.db
        .prepare("DELETE FROM physical_resource_holds WHERE citizen_id=?")
        .run(this.citizenId);
      this.store.db
        .prepare("DELETE FROM physical_world_claims WHERE citizen_id=?")
        .run(this.citizenId);
      this.audit("release_work", this.citizenId);
    });
  }

  private expire(now: number): void {
    this.store.db
      .prepare(
        `DELETE FROM physical_resource_holds WHERE expires_at<=? OR community_id <> COALESCE(
      (SELECT m.community_id FROM community_members m WHERE m.citizen_id=physical_resource_holds.citizen_id),
      'unaffiliated:' || citizen_id)`,
      )
      .run(now);
    this.store.db
      .prepare(
        `DELETE FROM physical_world_claims WHERE expires_at<=? OR community_id <> COALESCE(
      (SELECT m.community_id FROM community_members m WHERE m.citizen_id=physical_world_claims.citizen_id),
      'unaffiliated:' || citizen_id)`,
      )
      .run(now);
  }
}

const projectTable = (forGroup: boolean) =>
  forGroup ? "community_building_projects" : "citizen_construction_projects";

const physicalStores = new WeakMap<CivilizationStore, CommunityPhysicalState>();
export function communityPhysicalState(store: CivilizationStore): CommunityPhysicalState {
  let physical = physicalStores.get(store);
  if (!physical) {
    physical = new CommunityPhysicalState(store);
    physicalStores.set(store, physical);
  }
  return physical;
}
