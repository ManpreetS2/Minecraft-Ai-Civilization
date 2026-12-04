# Shelter independent QA — Round 27 adjudication (additive)

Claude 2's unchanged `qa/shelter-complete-qa` kit is preserved byte-for-byte where possible.

## Fixed on `agents/cursor-lead-v1-round27`

| Finding | Status | Notes |
|--------|--------|-------|
| **S1** wrong/hazard optional occupants | **Fixed** | `validateExpandedStructure` counts wrong optional non-air as `wrong` and refuses COMPLETE. |
| **S3** validator `placed` inflation | **Fixed** | `placed` increments only for non-implied, non-`skipIfSolid` matches; session/project counters aligned. |
| **S5** false success while session BLOCKED | **Fixed** | `advanceBlueprintBuild` no longer returns `ok` on BLOCKED; `buildShelter` surfaces BLOCKED honestly. |
| **S6** placement on another citizen's site claim | **Fixed** | `buildShelter` checks `construction_site` claim before physical advance (V1 `buildShelter` path). |
| **T11** hollow door/roof reuse | **Fixed** | `USE_EXISTING` requires static `validateExpandedStructure` pass. |
| **S2** charcoal identity | **Already fixed** round 25 (`301f9ce`) | — |

## Historical characterization rows (still red by design)

| Test | Why it stays red |
|------|------------------|
| **T8.2 / T8.6** | Documents pre-fix `placed=58` / `total=46` inflation. Repaired semantics: **45/45** on required-placeable basis — see additive `test/t8-round27-contract.test.ts`. |
| **T3.\*** | Requires `QA_BASE_WT` baseline worktree at `d9acdf5`; run on Windows acceptance host with both trees checked out. |
| **T7.4** | Dual independent settlement stores without community coordination; **not V1 community-scoped production**. V1 path covered by **T7.1** (shared runtime). |

## Windows acceptance slice

Hosted job `windows-v1-required` in `.github/workflows/offline-acceptance.yml` runs shelter contract tests T1/T7/R27 on `windows-latest`.