# V1 autonomous shelter progress — Codex integration handoff

## Branch

`agents/cursor-v1-autonomous-shelter`  
**Base:** `94a6b662d3ee6170b66c96bfde7feacc84776efc`  
**Independent of** food R18 (`9fb62ae`), action-audit (`48909c6`), and protected Codex integration tips — do not squash without review.

## Purpose

Offline citizen progress from **no shelter** → **verified basic shelter placements** through the real planner → executor → construction pipeline (no gifted building, unlimited stock, or fabricated COMPLETE).

## What changed

| File | Why |
| --- | --- |
| `packages/agent-core/src/planner.ts` | Personal carried wood (`logs×4 + planks ≥ 12`) unlocks `buildShelter` without requiring `settlement.wood` stockpile |
| `packages/agent-core/src/executor.ts` | `obtainItem` honors `plan.count` (1–64) for construction procurement bites |
| `packages/agent-core/src/autonomous-shelter-progress.test.ts` | 11 offline planner + pipeline regressions (empty-start, missing resources, failCrafts, water, interrupt/resume, two-citizen claims, obtain count, LLM invent) |
| `qa/v1-autonomous-shelter/**` | Evidence + this handoff |

**Not edited:** AgentManager, providers, PaidRequestGate, auth, launch guards, Codex food paths, ACE `buildStructure` / `workshop_cabin_v1` defaults.

## Offline claim

With `NEED_HOUSING` (or personal wood ≥ 12 plank-equivalent), a citizen gathers observable trees, crafts tools/materials via the real craft fixture, claims a construction site, and advances `basic_shelter_v1` with **world-verified placements**. Failures stay honest (no trees → no fabricate; craft fail → fail; water site → refuse; second citizen cannot steal the first's claim; unauthorized LLM invent action fails closed).

## Honest partial progress

Empty-start evidence (`qa/v1-autonomous-shelter/evidence/empty-start-progress.json`) reaches **FLOOR** with verified placements (`worldPlacements ≥ 1`, `placed ≥ 1`). Full `shelterComplete` / COMPLETE may still stall on torch/coal or later stages — that is not claimed as a free COMPLETE win.

## Cherry-pick / integrate

```bash
git fetch windows-backup agents/cursor-v1-autonomous-shelter
git cherry-pick <final-sha>   # or merge the branch into your integration tip
pnpm exec vitest run packages/agent-core/src/autonomous-shelter-progress.test.ts \
  packages/agent-core/src/planner.test.ts \
  packages/agent-core/src/build-structure.test.ts \
  packages/agent-core/src/construction-production-path.test.ts
pnpm --filter @civ/agent-core exec tsc -p tsconfig.json --noEmit
```

## Interface notes for Codex (no shared-runtime edits required)

None for this deliverable. Wiring stays in planner + executor `obtainItem` count. Optional later (Codex-owned if touching manager/ACE):

1. Manager `STARTER_SHELTER` resume path vs legacy `buildShelter`.
2. ACE default `workshop_cabin_v1` vs V1 `basic_shelter_v1` alignment.
3. Inventory shortfall accounting for logs×4 when procurement bites.

## Not claimed

Live Paper shelter builds, Windows acceptance, paid-model autonomy, full COMPLETE without coal/torches, ACE `buildStructure` as the empty-start path.
