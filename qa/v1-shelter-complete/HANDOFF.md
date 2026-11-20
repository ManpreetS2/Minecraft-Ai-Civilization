# V1 shelter COMPLETE follow-up — Codex integration handoff

## Branch

`agents/cursor-v1-shelter-complete`  
**Base:** `d9acdf528b6425aa689cb5c675fb9f8e7f63326d` (`agents/cursor-v1-autonomous-shelter`)  
Independent of Codex integration / manager / provider / auth / launch-guard tips.

## Root cause (why COMPLETE stalled)

1. `buildShelter` only procured planks; door / chest / torch hits returned `ITEM_NOT_FOUND` with no obtain pass → endless build retries.
2. `obtainItem("torch")` preferred **charcoal** (furnace-only); charcoal was treated as a gatherable that does not exist as a world block.
3. Offline craft fixture did not drop coal from `coal_ore` and did not place door upper halves → door verify failed even when materials existed.
4. Static validation counted missing **optional** lighting/chest as `STRUCTURE_INCOMPLETE`.

## What changed

| File | Why |
| --- | --- |
| `packages/agent-core/src/construction.ts` | On `ITEM_NOT_FOUND`, `obtainItem` the missing block once; if optional lighting/chest cannot be obtained, drop that extra and continue (no endless retry) |
| `packages/skills/src/obtain.ts` | Torch prefers gatherable **coal**; charcoal gather maps to coal ore; coal substitutes when charcoal was requested as lighting fuel |
| `packages/skills/src/testing/mineflayer-craft-fixture.ts` | `ores` seeding; coal_ore→coal drops; door upper-half placement; chest `openContainer` stub |
| `packages/minecraft-knowledge/src/structures.ts` | Missing optional planned blocks no longer fail static COMPLETE |
| `packages/agent-core/src/autonomous-shelter-complete.test.ts` | Offline COMPLETE / torch / no-coal recovery / interrupt-resume |
| `qa/v1-shelter-complete/**` | Evidence + this handoff |

**Not edited:** AgentManager, providers, PaidRequestGate, auth, launch guards, Codex food paths.

## Offline claim

Empty inventory + observable trees + coal ore → gather/craft (including torches from coal+stick) → place door/chest/lighting → world-verified `basic_shelter_v1` **COMPLETED** / `shelterComplete=true`.

No coal ore → optional lighting dropped after honest obtain failure; door+chest still craftable → COMPLETE without fabricating coal/torches.

Interrupt mid-build → resume without zeroing placements → COMPLETE.

## Cherry-pick / integrate

```bash
git fetch windows-backup agents/cursor-v1-shelter-complete
git cherry-pick <final-sha>
pnpm exec vitest run packages/agent-core/src/autonomous-shelter-complete.test.ts \
  packages/agent-core/src/autonomous-shelter-progress.test.ts
pnpm --filter @civ/agent-core exec tsc -p tsconfig.json --noEmit
pnpm --filter @civ/skills exec tsc -p tsconfig.json --noEmit
pnpm --filter @civ/minecraft-knowledge exec tsc -p tsconfig.json --noEmit
```

## Interface notes for Codex

None required for shared runtime. Optional later: manager STARTER_SHELTER resume alignment; ACE `workshop_cabin_v1` vs `basic_shelter_v1`.

## Not claimed

Live Paper, Windows acceptance, paid-model autonomy, charcoal furnace smelting path (coal ore is the supported lighting fuel gather).
