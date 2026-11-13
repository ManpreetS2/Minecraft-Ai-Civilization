# QA Round 7, Mission 2 — adjudication of the chest-contract migration (baseline PR #162)

QA-only. Baseline `0edf259e0f342c2973834e82427b8b8ee658b125` (#162; production = frozen #154 `3ddc5cdd…`); production under adjudication `e16e07e38137bacc97fc4e578aca5ecec02d16f4` (#173) and its byte-identical chest sources in the #180 successor `432ceecafbb4c99928c3a7ea52a55478958750cc`. Windows 11, offline; no Paper, paid calls, keys, merges or acceptance change. **No historical independent test was edited or deleted.** Originals stay in the tree, red where they are red.

## Decision in one paragraph

Codex's six replacement assertions in #162 are **not approved as the sole replacement**: they pass on #154's production as well (6/6), i.e. they do not check direction, count, contents, access, position, measurement status, correlation or persistence-equality of the receipt, so they cannot tell the old schema from the new contract. I wrote a stricter adjudicated suite (`qa/round7-contract-qa`, 9 tests) that keeps **every physical protection** of the originals and adds those checks. It is **red 7/9 on #154's production and green 9/9 on #173/#180**, so it discriminates. **Approved: the strict suite, for #173 and the #180 chest sources only.** Approval does not cover QA173-M1/M2 (Mission 1), which these scenarios do not reach.

## Which old assertions are invalid and which still detect real defects

| Original assertion | Status on #173 | Classification | Replacement and what is preserved |
| --- | --- | --- | --- |
| QA103 deadline `deposit_personal` / `withdraw_personal` / `deposit_household` (and `withdraw_household`, same shape) — selects `AbandonedActionObservation` with `observedResult.data.count/deposited` | red | **Invalid selector.** The wrapper schema no longer exists; the protection (a timed-out transfer stays visible with its real count, cannot succeed later, cannot write authoritative storage) is **retained** | strict replacement: one `AbandonedTransferObservation`, zero wrappers, direction/item/access/position/contents consistent with the final physical state, `count` = positive citizen delta = container delta, receipt `citizenAfter`/`containerAfter` equal the world (no rollback, nothing invented), no terminal success before or after return, settlement/home projection byte-identical, `reconciliation:PENDING`, `authoritativeStorageUpdated:false` on every pending record, no "resolved" status anywhere, persisted payload equals emitted payload, `actionId` joins exactly one `ActionStarted` |
| QA103-I1 "an abandoned deposit leaves TWO wrapper records" | red | **Invalid characterization.** It pinned a defect (duplicate records) that #170–#173 fixed. Flipping it is the intended effect | one pending physical receipt, zero cancellation wrappers; a cancelled command result is never a second movement |
| QA103 direct-signal (`abandoned(h).length >= 1`) | red | **Invalid selector** | cancelled, one consistent physical receipt (count = what actually left the citizen), no success terminal, conserved |
| QA103 "caller abort mid-window" ×4 cases, pre-aborted signal | green | **Still valid, unchanged** | kept and re-run inside the strict suite |
| QA103 call-site set (`the production files that call the chest skills are exactly the reviewed set`) | red on Windows | **Still detects legitimate defects** (a new, unreviewed call site). Fails here on `\` vs `/` path separators, not on content | fix the path normalization in the test; do not delete it |
| QA103 home-ops `finally { if (storageActionCurrent(` source-text check | red | **Obsolete by refactor** (lease release moved to acquisition identity in #133; transfer events moved into `inventory-service`). The *behaviour* is covered by 20/20 lease and event tests and the strict suite | replace with behavioural tests (already present); keep the original file as history |
| QA78 `bread === 0` after an unsuccessful withdraw (`lifecycle.test.ts:243`) | red | **Invalid.** It demanded an inventory rollback that contradicts a movement that really happened; physical truth is never rolled back | strict replacement: citizen 1 / chest 3, result non-success, no `ItemWithdrawn`/`ActionCompleted`, exactly one `CONFIRMED_MOVEMENT` receipt with `count` 1 |
| QA78 `result and inventory agree at every offset` — **clause "result is success with count == moved"** | red since **#172** | **Obsolete by contract change** (undisclosed in the PR text, see QA172-L1): the skill now returns CANCELLED and the receipt carries the movement | clause replaced by: non-success result **and** exactly one `CONFIRMED_MOVEMENT` receipt whose `count` equals the movement, at abort offsets 0/20/60/100/130/160/220 ms |
| same test — clauses "no `ItemWithdrawn` after abort", "no window click after abort", "success but nothing moved" | green | **Still valid** | **preserved verbatim** in the replacement |
| QA78 `a transfer that already happened is still reported as success` (QA78-L1 control) | red since #172 | **Obsolete by the same contract change** | covered by the replacement above (movement kept: chest −2, citizen +2, one receipt) |
| QA78 timers ("5 ms interval yields ≥ 2 ticks") | red on Windows | **Host artifact** (timer granularity; also red on the pre-integration #88 head). Not a protection to migrate | none |
| Round 6 "no receipt after a resolved no-effect operation" (the two older authored expectations, 4/6) | red | **Contract disagreement, not a defect:** an abandoned resolved operation whose views stay unchanged for the bounded window is now `ZERO_OBSERVED`, a receipt with `count:null`, because actual movement stays unresolved (lag after the window). I verified it is never numeric zero and never `CONFIRMED_ZERO`. A *non*-abandoned no-op still yields a plain failure with no receipt | strict suite and Mission 1 matrix |

## Verification of the requested properties (all on #173, strict suite 9/9; #180 the same)

* **Conservation of citizen/container items:** `held + stock == 4` at return and after the observation, for deposit and withdraw, personal and household.
* **No invented rollback:** the receipt's `citizenAfter`/`containerAfter` equal the final physical world in every case.
* **No late terminal success after cancellation:** no `ItemDeposited`/`ItemWithdrawn`/`ActionCompleted` anywhere in the run, before or after return.
* **No duplicated physical receipts / no wrapper:** exactly one pending record per transfer.
* **`authoritativeStorageUpdated:false`** on every pending record; the settlement row and home membership are byte-identical before and after.
* **Consistent metadata:** `direction`, `item`, `access` (= purpose), `position` (= the chest), `contents` (`{item: containerAfter}`), `count` all agree with the physical delta.
* **Persistent correlation:** persisted payload equals emitted payload; `actionId` joins one `ActionStarted`; `runId` null and `correlationComplete:false` when no run id exists (Mission 1: 5/5 with a real manager, including spoofed plan ids ignored). Runtime ids are not Paper transaction signatures.
* **Honest unresolved status:** `PENDING` after 3.3 s, nothing claims resolution, no automatic reconciler exists.
* Mutation check: 5 of 6 production mutations (access, authoritative flag, direction, count, contents) turn the strict suite red; the sixth (`CONFIRMED_ZERO`) is killed by the Mission 1 matrix.

## Conditions on the approval

1. Originals stay, annotated as "historical, selector superseded"; migration only adds the strict suite beside them.
2. The strict suite must stay red on #154-style production (it is the guard that the replacements remain meaningful).
3. QA173-M1/M2 must be fixed before the contract is described as "unknown movement is never silently discarded".
4. The QA103 call-site test needs the path fix, the home-ops text tripwire needs a behavioural replacement, and QA78's two result clauses need the explicit migration above; none of that changes production.

Reproduce: overlay `qa/round7-contract-qa` plus the original `qa/v103` and `qa/v78` onto the frozen tree; `pnpm exec vitest run -c qa-indep/round7-contract-qa/vitest.config.ts`. On #162 (`pnpm exec … round6-contract`) the author's six replacements pass 6/6; the strict suite is 2/9 there.
