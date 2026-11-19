# Food survival Round 18 repair (Cursor)

**Parent:** `dfaaa4c1806bdc292b375468ca04b6f52b293e63`  
**Head:** `b374eac9946524de5833b62bbdbe486b67ca65a2`  
**Independent review:** `qa/c1-r17-food` @ `a7766734a57cd8ccfab5dbfa03386dd1e29e4f1f`  
**Branch:** `agents/cursor-food-survival-r18`  
**Tracking:** #51, #181

Leave action-audit `48909c6` unchanged.

## Fixed

| ID | Fix |
| --- | --- |
| **R1** | Mission 018M scenario 2 now expects `huntAnimal` (intended contract after animals appear post food-search backoff); keeps observeNearby when animals are absent. |
| **R2** | Cook requires a known settlement furnace; planner fuel uses `isSmeltFuelItem` / expanded furnace `SMELT_FUEL_ITEMS`; cook failure streak backs off `WORKSTATION_UNAVAILABLE` / `MISSING_FUEL` / `SMELT_FAILED`. |
| **B3** | Invalid `huntAnimal` `plan.item` → `INVALID_ARGUMENT` (no silent prey substitution). |
| **B4** | Hunt success requires that animal's food product gain; unrelated bread pickup is not credited as `hunt:cow`. |
| **D3/D4** | `COOK_OUTPUT` / `COOKABLE_RAW` use `Map`; cook count must be integer 1–64; prototype keys refuse safely. |
| **C3/C4/D6** | `huntAnimal` / `smeltItem` honour `isActionCurrent` (supersession / stale action). |
| **D5** | Cancelled cook recovers furnace input/fuel via `takeInput`/`takeFuel` before close. |
| **E3** | Bounded hunt/gather failure backoff → observe/fish/farm instead of endless re-attack. |

## Remaining / documented (not claimed closed)

| ID | Status |
| --- | --- |
| **E1 executor SMELT_FAILED on fixture without openFurnace stub** | When the planner does not select cook (no known furnace), Claude's E1 still force-runs `smeltItem`; fixture may return `SMELT_FAILED` for reasons outside fuel agreement. Fuel agreement itself is covered by planner+known-furnace unit tests and expanded `SMELT_FUEL_ITEMS`. |
| **Unfiltered nearby pickup after preferred drop miss** | Hunt still falls back to any nearby drop after the preferred food drop miss (so B4's "bread was taken" control remains true). Attribution is fixed; fully scoped pickup-only-from-drop-table is a follow-up. |
| **Live Paper / manager e2e** | Not covered (Mac offline fixtures only). |

## Codex integration

1. Integrate `agents/cursor-food-survival-r18` (this tip) onto the V1 integration branch — not `dfaaa4c` alone.
2. Re-run unchanged `qa/c1-r17-food` (23/23) and full `pnpm test` on the integration tip.
3. Do not reopen action-audit `48909c6` for this work.
4. Ensure settlement furnace remembering on successful smelt is preserved when merging workstation ownership changes.
