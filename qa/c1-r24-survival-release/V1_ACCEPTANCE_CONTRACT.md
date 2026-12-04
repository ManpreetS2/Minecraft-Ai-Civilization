# V1 physical survival acceptance contract (Cursor additive)

Owner scope: production hunting **deferred** ([#51](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890)).

## Mandatory

- `HUNT-8` in frozen `qa/c1-r22-food/test/hunt22.test.ts` — **PASS required**.
- HUNT-1–6 fixture provenance controls — **PASS required** (unchanged independent file).
- Pre-attack refuse + capability-aware planner suppression (R24 code).
- No artificial food grants; empty-start berry path remains honest.

## Deferred (never PASS)

Run original probes unchanged; record outcome as **DEFERRED**, not green:

| Probe | Expected test result | V1 gate |
|-------|----------------------|---------|
| HUNT-PROD-1 | FAIL (no `MinecraftBody.collectHuntDrop`) | Excluded |
| HUNT-PROD-2 | FAIL (offline demo bodies) | Excluded |

## Historical (unchanged file, document only)

| Probe | Note |
|-------|------|
| HUNT-7 | Expects kill-then-`FOOD_NOT_ACQUIRED`; **intentionally incompatible** with R24 safe refusal |

## Reporter

```bash
node qa/c1-r24-survival-release/scripts/v1-hunt-gate-report.mjs
```