# V1 explicit demo roster — Codex integration handoff

## Branch

`agents/cursor-v1-demo-roster`  
**Base:** `de8af2ed0d1d36b21fd154d0efa091459b0c8d73`  
**Independent of** `agents/cursor-empty-start-food-survival` (`dfaaa4c`) — do not squash them together without review.

## Purpose

Remove ambiguity about how many citizens a V1 trial uses. Legacy `SIM_CITIZEN_COUNT` default remains **5** for historical paths; the new entrypoint never falls back to five.

| Mode | Count | Shape |
| --- | ---: | --- |
| `one_citizen` | 1 | Atlas / GPT smoke preparation |
| `one_v_one` | 2 | 1 GPT + 1 Claude, communities north/south |
| `two_v_two` | 4 | 2 GPT + 2 Claude, opposing single-family communities |

## Files

| Path | Role |
| --- | --- |
| `packages/shared/src/v1-demo-roster.ts` | Canonical rosters + `composeV1DemoRoster` / validate / format |
| `packages/shared/src/v1-demo-roster.test.ts` | Focused offline unit tests |
| `packages/shared/src/index.ts` | Re-export |
| `apps/orchestrator/src/v1-demo-entrypoint.ts` | CLI composition display; proves launch guard intact |
| `apps/orchestrator/src/v1-demo-entrypoint.test.ts` | CLI smoke |
| `apps/orchestrator/package.json` | script `v1:demo` |

**Not edited:** AgentManager, providers, PaidRequestGate, auth persistence, `runtime-launch-policy.ts`, Claude 1/2 suites, food-survival branch.

## Operator commands

```bash
pnpm --filter @civ/orchestrator v1:demo -- --mode one_citizen
pnpm --filter @civ/orchestrator v1:demo -- --mode one_v_one --execution offline_simulation
pnpm --filter @civ/orchestrator v1:demo -- --mode two_v_two --execution future_live_trial
```

`--live` / launch-bypass flags are refused. `future_live_trial` still hits `assertLiveRuntimeLaunchAllowed()` and does not start Paper.

## Interface note for Codex (optional follow-up)

`apps/orchestrator/src/independent-offline-runtime.ts` still requires:

- `DEMO_PROFILE === "none"`
- assignment length ∈ {2, 4} matching `SIM_CITIZEN_COUNT`
- equal GPT/Claude counts and two equal communities

It does **not** yet call `composeV1DemoRoster`. Recommended later wiring (Codex-owned if touching that file):

1. Accept a pre-validated `V1DemoComposition` (or mode) from this module.
2. Map composition.roster → assignments JSON / manager roster.
3. Keep refusing live launch; do not add a config bypass.
4. Optionally allow `one_citizen` offline path separately from the 2/4 independent runtime.

No change required for this Cursor deliverable to be reviewable offline.

## Verify

```bash
pnpm exec vitest run packages/shared/src/v1-demo-roster.test.ts apps/orchestrator/src/v1-demo-entrypoint.test.ts
pnpm --filter @civ/shared exec tsc -p tsconfig.json --noEmit
pnpm --filter @civ/orchestrator exec tsc -p tsconfig.json --noEmit
```
