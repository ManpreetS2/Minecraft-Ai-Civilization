# QA Round 7, Mission 1 — is QA154-M1 fixed? Review of the #170 → #172 → #173 chest lineage

QA-only. Windows 11, Node 22.17.1, offline: no Paper, no paid calls, no keys, no protected worlds, no merges, no acceptance change. Every candidate was frozen at its exact head (re-fetched before testing), installed from its lockfile in its own detached worktree, and tested with overlays in `qa-indep/` (the candidate tree was never edited).

| PR | Frozen SHA |
| --- | --- |
| #154 (baseline with the defect) | `3ddc5cdda6e7c309ddccac082cda4bbde6be5dc5` |
| #170 | `2e7e860ee1d54db086e5d9c1008c754176d0f628` |
| #172 | `8473127c02f9a30b1282f5bd3403fc70807d1e7e` |
| **#173 (reviewed head)** | `e16e07e38137bacc97fc4e578aca5ecec02d16f4` |
| Successor runtime #180 (frozen by #182) | `432ceecafbb4c99928c3a7ea52a55478958750cc` — chest sources `inventory-service.ts`, `executor.ts`, `manager.ts`, `context.ts`, `home-ops.ts` are byte-identical to #173 |

## Verdicts

1. **QA154-M1 itself: FIXED.** The original reproduction, rerun **unchanged** (`qa/round5-security/defects/receipt-suppression.test.ts` from QA PR #167), is **red on #154** (`expected 0 to be >= 1`) and **green on #170, #172, #173 and #180**. The sibling parity tests (`abandoned-observations.test.ts`: at most one pending record per transfer; withdraw/deposit field parity) go 2 red/2 green on #154 → 4/4 on #170 and #173 (#172 still red on parity by one field; #173 fixes it).
2. **#173 exact source, `e16e07e38137bacc97fc4e578aca5ecec02d16f4`: CHANGES REQUIRED.** M1 is closed, but the stated contract — *unknown movement is never silently discarded* — is **not** met on several paths (QA173-M1) and a receipt is lost on the shutdown path (QA173-M2). Both are reproduced below, and both are present unchanged in the #180 successor. Neither is a regression from #154 (the same paths were also unrecorded there); they are gaps in the new contract.

## The three states are semantically correct where they are produced

Independent matrix (`qa/round7-chest-qa/test/chest-uncertainty.test.ts`, 32 tests; `correlation-persistence.test.ts`, 8 tests), real executor, real action boundary with production grace, real `AgentManager` bus and SQLite where noted. On #173, **all 18 contract-semantics tests pass**:

* **CONFIRMED_MOVEMENT** requires matching positive citizen and container deltas: abandoned at confirmation with the server sync lagging 60 / 150 / 1000 / 2000 ms (both directions) yields exactly one `AbandonedTransferObservation`, `count` equal to the physical movement (withdraw 1, deposit 4 carried), `authoritativeStorageUpdated:false`, `reconciliation:PENDING`, no terminal success, no `ActionCompleted`, conservation of items.
* **ZERO_OBSERVED**: nothing ever moves (both directions) → one receipt after the bounded 2.5 s observation, `count:null`, never numeric zero.
* **UNKNOWN**: container view or inventory view unavailable after the click → `count:null`, `containerAfter`/`citizenAfter`/`contents` are JSON `null`, not zero; exactly one receipt; nothing thrown to the caller.
* A sync lag of 3200 ms (beyond the 2500 ms bounded wait) on an abandoned operation yields ZERO_OBSERVED/UNKNOWN with `count:null`, one receipt, physical movement still conserved, and the receipt stays `PENDING`.
* Mutation check of my own tests: changing `access`, `authoritativeStorageUpdated`, `direction`, `count`, `contents`, or the status to `CONFIRMED_ZERO` each turns a test red (6 of 6 mutants killed).
* The lineage shows the semantics arriving in order: #154 2/40 of my matrix passes, #170 5/40, #172 14/40, #173 29/40 (the rest of the #170/#172 reds are fields that only exist from #173: `measurementStatus`, correlation ids).

Interleaved citizens (two citizens, one shared chest, both abandoned): each receipt names its own citizen, confirmed counts never exceed the physical movement, a citizen whose own click moved nothing is never credited with another's movement, no terminal success (2/2).

Persistence and correlation (real manager event bus → SQLite; 5/5): every contract field is persisted with JSON nulls preserved and joins to its `ActionStarted` record by `actionId`/`runId`; a model plan cannot supply or override `runId`, `actionId`, `transferId`, `citizenId`, `count`, `measurementStatus` or `reconciliation`; with no `runId` in the context the receipt keeps `runId:null` and `correlationComplete:false` (no run id is invented); two sequential abandoned actions get distinct `actionId` and `transferId` and each joins only its own action; `SimEvent.id` stays unique. **These ids are harness-generated correlation values, not Paper transaction signatures**: the receipt contains no signature, attestation or server field (tested).

Claims and leases: original QA103 on #173 unchanged (13/20; same seven reds as on #154: five obsolete wrapper selectors, one Windows path separator, one stale source-text tripwire; see Mission 2), QA103 defects 2/2, my lease/event suites from #142 20/20.

## Findings

**QA173-M1 (Medium) — a physical transfer that the harness could not observe is silently discarded on four paths.** The abandoned-after-resolution path records an UNKNOWN receipt; these paths record nothing at all, although the controlled server applies the movement (`qa/round7-chest-qa`, **10 red on #173**, 5 per direction):
1. *The window rejects after the click was sent* (disconnect-like; `chest.withdraw/deposit` throws after the click reached the wire and the server then applies it). The throw goes to the `catch` that returns `CONTAINER_BUSY`; no receipt, abandoned or not.
2. *Not abandoned, and slot sync lands after the 2.5 s bounded wait* (3200 ms): the operation returns `VERIFY_FAILED`/`DEPOSIT_FAILED` (a retryable failure) and the late movement is recorded nowhere; the abandoned branch records the same condition as a receipt.
3. *Not abandoned, and the inventory view throws right after the click*: the bounded wait is cut short, the action fails with "measurement unavailable", movement unrecorded.
4. *`chest.close()` throws after a completed movement*: the `catch` turns a completed transfer into `CONTAINER_BUSY`; nothing recorded.
Minimal repair: emit the existing pending receipt (UNKNOWN, nulls) from the `catch` once the click has been issued, guard `chest.close()` in the normal path as it is already guarded in the abandoned path, and apply the abandoned branch's "unresolved → receipt" rule to the non-abandoned failure returns. No new event type is needed.

**QA173-M2 (Medium) — a pending receipt is lost when shutdown happens while a transfer is still in its observation.** `AgentManager.stop()` aborts every action, drains the boundary promises (which resolve quickly), closes the tracker and the store; the skill keeps observing for up to 2.5 s afterwards, emits its receipt, and the event listener drops it (`if (!ops.canWrite() || !store.isOpen()) return`). Reproduced with the real manager: the receipt is emitted but never written (`correlation-persistence.test.ts`, 1 red on #173). This is the shutdown path the mission named; an interrupted chest transfer at shutdown leaves no durable record. Minimal repair: track the abandoned continuation in the drain, or write the receipt synchronously before the boundary resolves, or let the listener persist late receipts until the store actually closes.

**QA172-L1 (Low, contract change) — the withdraw skill now returns CANCELLED for a movement it has confirmed.** #172 (kept in #173) changed the abandoned-and-moved branch from `ok({count})` to `cancelledResult`. Two *original* QA78 assertions go red because of it (`result and inventory agree at every offset`, `a transfer that already happened is still reported as success`); they were green on #154/#170. This is not mentioned in the PR bodies. It is an acceptable contract change **only** because the receipt carries the movement; adjudicated in the Mission 2 report, with the unchanged clauses of those two tests preserved.

## What is still not claimed or proven

* No real Paper timing: transfers later than the bounded window remain unproven.
* No durable exactly-once service, no automatic reconciler, no server transaction identity.
* CONFIRMED_MOVEMENT means equal positive deltas in the harness's own two views; a coincidence (another citizen's movement plus a ground pickup) could in principle produce equal deltas for the wrong cause. Not demonstrated here; stated as a limit of any client-side measurement.

Reproduce: overlay `qa/round7-chest-qa` and `qa/round5-security` (QA PR #167) onto each frozen tree; `pnpm exec vitest run -c qa-indep/round7-chest-qa/vitest.config.ts`.
