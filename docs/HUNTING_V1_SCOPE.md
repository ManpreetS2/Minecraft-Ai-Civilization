# Hunting — V1 scope (owner decision, 2026-12-03)

**Authoritative:** [Issue #51 owner adjudication](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890)

## Binding decision

**Production attributed animal hunting is deferred** from the initial V1 demonstration and its prerequisite **1v1** trial. This is **not**:

- removal of the survival requirement,
- a waiver of resource-ownership / cancellation / authorization / containment controls,
- permission to fake food or run heuristic kill→loot attribution.

## Preserved for future work

- `huntAnimal`, `collectHuntDrop`, fixture positive controls (HUNT-1–6).
- Original independent `qa/c1-r22-food` at `8c6e984` (unchanged assertions).
- Research path for trusted Paper-side attribution (no V1 plugin).

## V1 runtime behavior

| Mechanism | V1 |
|-----------|-----|
| Pre-attack refuse without `collectHuntDrop` | **Required** (HUNT-8) |
| `supportsAttributedHunt: false` on stock body | **Required** |
| Planner / gatherFood must not loop unsupported hunt | **Required** |
| Production hunt food | **Deferred** (HUNT-PROD reported DEFERRED, never PASS) |
| Berries, crops, fish, withdraw, eat held food | **In scope** |

## Independent QA adjudication (Claude 1 / release gate)

| Probe | V1 mandatory gate |
|-------|-------------------|
| HUNT-8 | **YES** — must pass |
| HUNT-1–6 (fixture) | **YES** where applicable to safety contract |
| HUNT-7 | **NO** — historical characterization; incompatible with safe refusal (document, do not rewrite) |
| HUNT-PROD-1/2 | **NO** — run unchanged; actual result **DEFERRED / NOT IMPLEMENTED**; never scored as PASS |

## Codex integration

Wire `BodyObservation.supportsAttributedHunt` and respect `huntAttributionBlocked` so unsupported hunting is not re-selected after observe/reconnect. No Paper hunting plugin for V1.