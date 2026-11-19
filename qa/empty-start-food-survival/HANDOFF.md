# Empty-start food survival — Codex integration handoff

## Branch

`agents/cursor-empty-start-food-survival` (from `de8af2ed0d1d36b21fd154d0efa091459b0c8d73`)

## What changed

Narrow food-action wiring only (no AgentManager / provider / auth / launch / containment edits):

| File | Why |
| --- | --- |
| `packages/agent-core/src/goal-dispatch.ts` | Allowlist `huntAnimal` / `smeltItem`; internal planner names `hunt_animal` / `smelt_item` |
| `packages/agent-core/src/executor.ts` | Executor cases; `gatherFood` uses `huntAnimal`; fishing without chest keeps catch (`depositCaught: false`) |
| `packages/agent-core/src/planner.ts` | Route to `huntAnimal` when animals appear after backoff; optional `smeltItem` when raw+fuel held |
| `packages/agent-core/src/activity-choice.ts` | `nearestHuntableAnimal` helper |
| `packages/agent-core/src/planner-food-backoff.test.ts` | Expect `huntAnimal` |
| `packages/agent-core/src/empty-start-food-survival.test.ts` | 8 offline survival regressions + allowlist/planner checks |
| `qa/empty-start-food-survival/**` | RED/GREEN evidence + this handoff |

## Cherry-pick / integrate

```bash
git fetch origin agents/cursor-empty-start-food-survival
git cherry-pick <final-sha>   # or merge the branch into your integration tip
pnpm exec vitest run packages/agent-core/src/empty-start-food-survival.test.ts packages/agent-core/src/planner-food-backoff.test.ts
pnpm --filter @civ/agent-core exec tsc -p tsconfig.json --noEmit
```

## Interface notes for Codex (no shared-runtime edits required)

None. Fixes stay inside executor / planner / goal-dispatch / activity-choice. Manager, PaidRequestGate, providers, and launch policy untouched.

## Offline claim

Citizens can pursue food from empty inventory via berries/crops/hunt/fish-into-inventory, eat with hunger verification, cook when fuel+raw held, and refuse honestly without chest privilege bypass.

## Not claimed

Live Paper survival, Windows acceptance, paid-model autonomy, 1v1/2v2 live demos.
