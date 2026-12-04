# V1 Round 29 — autonomy repair and acceptance integrity

**Candidate branch:** `integration/v1-round29` (from `agents/cursor-lead-v1-round29`)  
**Predecessor:** `integration/v1-round28` @ `2d7094d5f82b37490e29f1a2804964f566cc2cd3`

## Round 28 → 29 (this repair)

| Change | Status |
|--------|--------|
| XS-4 owned-shelter vs model alternative (`failure-backoff`, `planner`, `manager`) | **Fixed** — bounded `ownedShelterStall` deferral; hunger/reflex unchanged |
| Independent QA `qa/c1-r24` (byte manifest from `7226211c` / evidence `84bb38a`) | **Vendored unchanged** — 30/30 on dev after fix |
| `tools/ci/classify-action-audit.mjs` | **Fail-closed** — exact identities + failure substrings; no broad hunting regex |
| `tools/ci/classify-action-audit.selftest.mjs` | **Added** — signature drift + incomplete suite negative controls |
| Windows verify + hosted CI | **`qa/c1-r24` vitest mandatory**; classifier selftest; action-audit gate **UNRESOLVED** until Antigravity |
| `filesystem-safety.yml` | **Deduped** — no second full `pnpm test` (typecheck/build/lint only on that workflow) |

## Red → green (dev, macOS supplementary)

| Suite | Round 28 @ `2d7094d` | Round 29 head |
|-------|----------------------|---------------|
| `qa/c1-r24` XS-4 / XS-5 | XS-4 **red** (12× `buildShelter`) | **30/30 pass** |
| Production precedence | — | `autonomy-precedence` §14 + `failure-backoff` deferral unit |

## Remaining release blockers

| Item | Owner |
|------|--------|
| Action-audit production repairs (6 historical reds still exit 1) | Antigravity |
| Native Windows `run-acceptance.mjs` + hosted required jobs green | Claude 1 + owner push |
| C1–C4 containment positive controls | Claude 2 |
| HUNT-PROD | **Deferred** — never PASS |

## Verification entry points

- **Independent acceptance (authoritative):** `node qa/c1-r24/run-acceptance.mjs <sha>` on native Windows only
- **Windows one-command:** `pwsh -File scripts/verify-windows-v1.ps1 -ExpectedSha <sha>` (fails closed while action-audit UNRESOLVED)
- **Supplementary (dev):** `pnpm exec vitest run --config qa/c1-r24/vitest.config.ts`