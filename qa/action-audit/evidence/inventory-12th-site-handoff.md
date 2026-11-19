# Action-audit inventory 12th-site repair (Cursor)

**Base:** `e3cb55e72e160c50acc9a067aee51786b1b7c424`  
**Branch:** `agents/cursor-action-audit-repair`  
**Tracking:** #51, #181

## Original RED

```bash
pnpm exec vitest run --config qa/action-audit/vitest.config.ts --maxWorkers=1 --no-file-parallelism
# 67 passed / 1 failed (68 tests before new suite)
# FAIL coverage.test.ts: inventory-service.ts expected 11, scanned 12
```

Evidence: `qa/action-audit/evidence/red-inventory-12th-site.txt`

## Exact explanation of the 12th site

Added in `721dac8c665460ce30f0c6125e74181dc6a1118a` ("bind decisions to dispatch and durably reconcile scoped pending observations"):

`observeContainerCounts` → `ctx.bot.openContainer` at `packages/skills/src/inventory-service.ts` (~line 976).

It is a **read-only** nearby chest observation used by `packages/agent-core/src/pending-transfers.ts`. It never calls `deposit` / `withdraw`.

### All 12 scanned sites in `inventory-service.ts`

1. `equip`  
2. `unequip`  
3. `setQuickBarSlot`  
4. `tossStack`  
5. `toss` (typeId path)  
6. `toss` (count path)  
7. `openContainer` (depositItem)  
8. `chest.deposit`  
9. `openContainer` (withdrawItem)  
10. `chest.withdraw`  
11. `setControlState` (transfer step-back)  
12. **`openContainer` (observeContainerCounts)** ← the previously unaudited site

The coverage ledger still said `calls: 11` after the observation helper landed — stale metadata, not an invented PASS.

## Guard / security assessment

Already present before this repair:

- Distance ≤ 4 (no remote open path)
- Abort / `isActionCurrent === false` refused before open
- `openWindowBounded` races cancel/timeout and closes late windows
- No deposit/withdraw; inventory counts unchanged under cancel/timeout/disconnect/abandon
- Cross-citizen: only touches `ctx.bot`

Honesty gap found and minimally repaired:

- Cancel/timeout from `openWindowBounded` was swallowed as `VERIFY_FAILED`
- Now maps `WindowOpenError` to `CANCELLED` / `TIMEOUT` (same pattern as deposit/withdraw)
- Post-open abort/abandon closes the window and returns `CANCELLED` without a transfer

**Security impact:** no late inventory/world mutation hole. No authorization, launch-policy, or Manager changes. Pending-transfer reconciliation already treats any non-success observation as a no-op continue.

## GREEN

```bash
pnpm exec vitest run --config qa/action-audit/vitest.config.ts --maxWorkers=1 --no-file-parallelism
# 77 passed (77)  exit 0
```

Related offline regressions (exit 0): inventory-service, eat-food, craft-e2e-empty-start, collect-inventory-delta, session-isolation cancellation, ops-cancellation, pending-transfers, inventory-view, executor-food, planner-food-backoff; `qa/v1` ADV-07 shutdown (4 passed).

```bash
pnpm exec tsc --noEmit -p packages/skills/tsconfig.json   # exit 0
pnpm exec eslint qa/action-audit/src/coverage.ts qa/action-audit/test/observe-container.test.ts packages/skills/src/inventory-service.ts  # exit 0
```

## Files

- `packages/skills/src/inventory-service.ts` — WindowOpenError / post-open cancel honesty for observeContainerCounts
- `qa/action-audit/src/coverage.ts` — calls 11 → 12 + cancellation evidence text
- `qa/action-audit/test/observe-container.test.ts` — dedicated offline evidence
- this handoff + red/green evidence dumps

## Codex independent integration handoff

1. Merge or cherry-pick this branch onto the V1 integration tip only after re-running action-audit on the integration SHA (scanner must still report 12 for inventory-service).
2. Do **not** bump the expected count without the observe-container evidence suite.
3. No Manager / provider / launch-policy edits required for this finding.
4. Pending-transfer consumers: CANCELLED/TIMEOUT from observation remain non-success; no new reconciliation path required.
5. Historical `qa/action-audit/README.md` table (original PR #61 audit) left unchanged on purpose — executable ledger is authoritative.

Mac offline only. No Paper. No paid APIs. No protected merges.
