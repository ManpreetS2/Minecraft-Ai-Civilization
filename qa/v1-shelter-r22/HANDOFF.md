# Round 22 — shelter correctness hardening

## Branch

`agents/cursor-v1-shelter-r22-hardening`  
**Base:** `ad2f4dd937a1a32769e5053e64f61669cb759873`

## Investigation 1 — counters (placed 58 / total 46 / worldPlacements 47)

| Metric | Meaning |
| --- | --- |
| **58** | All expanded plan cells (12 skipIfSolid foundation + 46 non-skip), which old `revalidateSession` counted into `placed` |
| **46** | Non-skipIfSolid cells (old `revalidateSession` `total`, included implied door upper) |
| **45** | Required placeable cells (`!skipIfSolid && !impliedBySibling`) — `createBuildSession` total |
| **47** | Fixture `placeBlock` events (includes door upper half written as a second world write) |

**Defect:** `placed` and `total` mixed different sets; `placed` could exceed `total`.

**Fix:** `placed`/`total` always use the required-placeable set. Separate `observedSatisfied` records foundation + implied siblings. No clamping.

Post-fix COMPLETE evidence: `placed=45`, `total=45`, `observedSatisfied=58`, `worldPlacements=47`.

## Investigation 2 — optional validation

- Missing optional lighting: COMPLETE allowed.
- Missing roof / door / floor: still blocks COMPLETE.
- Wrong optional (dirt in torch cell): not counted as correctly placed; can fail `INTERIOR_UNREACHABLE`.
- Optional torch cannot conceal missing roof.
- **Bug found:** `crafting_table` / `furnace` expand always set `optional: true`, so workshop cabin’s required crafting_table was skippable after the optional-skip change. Fixed to honor `requiredFeatures`.

## Investigation 3 — coal vs charcoal

- `obtainItem("charcoal")` with only coal → **fails** (identity preserved).
- `obtainItem("charcoal")` with charcoal held → succeeds as charcoal.
- `obtainItem("torch")` gathers **coal** and crafts torch; does not invent charcoal.
- Missing coal / cancellation: honest failure; inventory preserved on cancel.

## Files

| Path | Role |
| --- | --- |
| `packages/skills/src/blueprint-build.ts` | Unified recount; `observedSatisfied` |
| `packages/skills/src/obtain.ts` | Charcoal identity; torch still coal-fueled |
| `packages/minecraft-knowledge/src/structures.ts` | requiredFeatures for crafting_table/furnace |
| `packages/agent-core/src/shelter-r22-hardening.test.ts` | Positive/negative coverage |
| `qa/v1-shelter-r22/**` | Evidence + this handoff |

## Not edited

AgentManager, cognition, food ownership, security gates, Codex branches, independent QA.
