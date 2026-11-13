import { randomUUID } from "node:crypto";
import { createEvent, type SimEvent, type Vec3 } from "@civ/shared";
import { observeContainerCounts, type SkillContext } from "@civ/skills";
import type { CivilizationStore } from "./store.js";
import { assertMayUseChest } from "./property-safety.js";
import { communityPhysicalState, physicalBlockKey } from "./community-physical-state.js";

const PROCESS_GENERATION = randomUUID();
export type TransferIntent = {
  transferId: string;
  direction: "deposit" | "withdraw";
  item: string;
  citizenBefore: number;
  containerBefore: number;
  position: Vec3;
  access: "personal" | "household" | "communal" | null;
};
type PendingRow = {
  queue_rowid: number;
  key: string;
  run_id: string;
  citizen_id: string;
  action_id: string;
  transfer_id: string;
  intent_json: string;
  receipt_event_id: string | null;
  revision: number;
  state: string;
};
export function migratePendingTransfers(store: CivilizationStore): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS pending_physical_transfers (
    key TEXT PRIMARY KEY, run_id TEXT NOT NULL, citizen_id TEXT NOT NULL, action_id TEXT NOT NULL,
    transfer_id TEXT NOT NULL, intent_json TEXT NOT NULL, receipt_event_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'PENDING', observation_json TEXT,
    UNIQUE(run_id,citizen_id,action_id,transfer_id));
    CREATE TABLE IF NOT EXISTS pending_transfer_scan (
      run_id TEXT NOT NULL, citizen_id TEXT NOT NULL, last_rowid INTEGER NOT NULL,
      PRIMARY KEY(run_id,citizen_id))`);
}
function key(run: string, citizen: string, action: string, transfer: string): string {
  return JSON.stringify([run, citizen, action, transfer]);
}
/** Write ahead of the click, so a crash or an unbounded provider/window promise cannot erase uncertainty. */
export function beginPendingTransfer(
  store: CivilizationStore,
  ctx: SkillContext,
  intent: TransferIntent,
): void {
  if (!ctx.runId || !ctx.citizenId || !ctx.actionId) return; // unbound legacy receipts remain events, never applied
  if (
    ![intent.citizenBefore, intent.containerBefore].every(
      (v) => Number.isSafeInteger(v) && v >= 0,
    ) ||
    ![intent.position.x, intent.position.y, intent.position.z].every(Number.isFinite)
  )
    throw new Error("invalid transfer intent");
  const started = store.db
    .prepare("SELECT payload FROM events WHERE type='ActionStarted' AND citizen_id=?")
    .all(ctx.citizenId) as Array<{ payload: string }>;
  if (
    !started.some((e) => {
      const p = JSON.parse(e.payload);
      return p.actionId === ctx.actionId && p.runId === ctx.runId;
    })
  ) {
    throw new Error("transfer intent lacks its runtime dispatch");
  }
  store.db
    .prepare(
      `INSERT INTO pending_physical_transfers(key,run_id,citizen_id,action_id,transfer_id,intent_json)
    VALUES (?,?,?,?,?,?)`,
    )
    .run(
      key(ctx.runId, ctx.citizenId, ctx.actionId, intent.transferId),
      ctx.runId,
      ctx.citizenId,
      ctx.actionId,
      intent.transferId,
      JSON.stringify({
        ...intent,
        dimension: ctx.bot.game.dimension,
        ownerGeneration: PROCESS_GENERATION,
      }),
    );
}
/** Called inside the same transaction as event persistence. Original physical/pending events are never rewritten. */
export function recordPhysicalReceipt(store: CivilizationStore, event: SimEvent): void {
  const p = event.payload;
  const pending = event.type === "SystemIncident" && p.kind === "AbandonedTransferObservation";
  if (!pending && event.type !== "ItemDeposited" && event.type !== "ItemWithdrawn") return;
  if (
    ![p.runId, p.actionId, p.transferId, event.citizenId].every(
      (v) => typeof v === "string" && v.length > 0,
    )
  )
    return;
  const k = key(p.runId as string, event.citizenId!, p.actionId as string, p.transferId as string);
  const row = store.db.prepare("SELECT * FROM pending_physical_transfers WHERE key=?").get(k) as
    PendingRow | undefined;
  if (!row) return;
  if (row.receipt_event_id && row.receipt_event_id !== event.id) {
    store.db
      .prepare(
        "UPDATE pending_physical_transfers SET state='QUARANTINED',revision=revision+1 WHERE key=?",
      )
      .run(k);
    return;
  }
  store.db
    .prepare(
      "UPDATE pending_physical_transfers SET receipt_event_id=?,state=?,revision=revision+1 WHERE key=?",
    )
    .run(event.id, pending ? "PENDING" : "SUCCESS", k);
}
/** Actor-scoped internal queue; a foreign caller never receives private container positions or contents. */
export function pendingTransfers(
  store: CivilizationStore,
  runId: string,
  citizenId: string,
): PendingRow[] {
  return store.db
    .prepare(
      `SELECT rowid AS queue_rowid,* FROM pending_physical_transfers
       WHERE run_id=? AND citizen_id=? AND state='PENDING'
       ORDER BY CASE WHEN rowid > COALESCE((SELECT last_rowid FROM pending_transfer_scan
         WHERE run_id=? AND citizen_id=?),0) THEN 0 ELSE 1 END,rowid LIMIT 8`,
    )
    .all(runId, citizenId, runId, citizenId) as PendingRow[];
}
/** Refresh last-observed storage, never infer the original movement or create a successful logical action. */
export async function reconcilePendingTransfers(
  ctx: SkillContext,
  store: CivilizationStore,
): Promise<void> {
  if (!ctx.runId || !ctx.citizenId) return;
  for (const row of pendingTransfers(store, ctx.runId, ctx.citizenId)) {
    if (ctx.signal?.aborted || ctx.isActionCurrent?.() === false) return;
    // Rotate even an inaccessible or unavailable row; retain uncertainty without starving later receipts.
    store.db.prepare(`INSERT INTO pending_transfer_scan(run_id,citizen_id,last_rowid) VALUES (?,?,?)
      ON CONFLICT(run_id,citizen_id) DO UPDATE SET last_rowid=excluded.last_rowid`)
      .run(ctx.runId, ctx.citizenId, row.queue_rowid);
    // A still-running continuation can apply a later movement. Only a terminal receipt is eligible for a refresh.
    const intent = JSON.parse(row.intent_json) as TransferIntent & {
      dimension: string;
      ownerGeneration: string;
    };
    if (!row.receipt_event_id && intent.ownerGeneration === PROCESS_GENERATION) continue;
    if (intent.dimension !== ctx.bot.game.dimension) continue;
    const purpose = intent.access ?? "communal";
    if (
      !assertMayUseChest(store, ctx.citizenId, intent.position, purpose, ctx.bot.game.dimension)
        .success
    )
      continue;
    const view = store.hasCommunities()
      ? communityPhysicalState(store).forCitizen(ctx.citizenId)
      : undefined;
    const asset = physicalBlockKey(ctx.bot.game.dimension, intent.position);
    const token = view?.containerObservationToken(asset);
    if (view && token === undefined) continue;
    const before = view ? undefined : JSON.stringify(store.getSettlement());
    const observation = await observeContainerCounts(ctx, intent.position);
    if (
      !observation.success ||
      ctx.signal?.aborted ||
      ctx.isActionCurrent?.() === false ||
      !store.isOpen()
    )
      continue;
    store.db.transaction(() => {
      const current = store.db
        .prepare("SELECT state,revision FROM pending_physical_transfers WHERE key=?")
        .get(row.key) as { state: string; revision: number };
      if (current.state !== "PENDING" || current.revision !== row.revision) return;
      if (
        !assertMayUseChest(store, ctx.citizenId, intent.position, purpose, ctx.bot.game.dimension)
          .success
      )
        return;
      const contents = observation.data.contents;
      if (view) {
        const old = view.observedContainerDetails(asset)?.contents ?? {};
        const full = { ...Object.fromEntries(Object.keys(old).map((k) => [k, 0])), ...contents };
        if (!view.recordContainerObservation(asset, full, { expectedRevision: token })) return;
      } else {
        const settlement = store.getSettlement();
        if (JSON.stringify(settlement) !== before) return;
        if (purpose === "communal") {
          if (
            !settlement.storage ||
            physicalBlockKey(ctx.bot.game.dimension, settlement.storage) !== asset
          )
            return;
          settlement.storageContents = contents;
          store.saveSettlement(settlement);
        }
        // Personal/household observations remain private in this actor-scoped inbox; no communal stock mutation.
      }
      store.db
        .prepare(
          "UPDATE pending_physical_transfers SET state='REFRESHED',revision=revision+1,observation_json=? WHERE key=? AND revision=?",
        )
        .run(
          JSON.stringify({ contents, observedAt: new Date().toISOString(), movementCount: null }),
          row.key,
          row.revision,
        );
      store.appendEvent(
        createEvent(
          "SystemIncident",
          {
            kind: "PendingTransferReconciled",
            runId: row.run_id,
            actionId: row.action_id,
            transferId: row.transfer_id,
            sourceReceiptId: row.receipt_event_id,
            resolution: "FRESH_AUTHORIZED_SNAPSHOT",
            movementCount: null,
            originalMovementRemainsUncertain: true,
          },
          ctx.citizenId,
        ),
      );
    })();
  }
}
