# V1 Round 28 — source composition ledger

**Candidate branch:** `integration/v1-round28` (from `agents/cursor-lead-v1-round28`)  
**Predecessor:** `integration/v1-round27` @ `7ba954741b4e29357fd33f6f94d86a58958fb9eb`

## Round 26 → 27 (already integrated)

| Layer | SHA / ref | Notes |
|-------|-----------|--------|
| Integrated base | `integration/v1-round26` @ `8d21d85` | Hunt early-refusal, capability dispatch, cooking backoff, alternative food |
| Codex containment (offline) | `cbae77a` cherry-picks on lead branch | Same stack as `integration/v1-windows-runtime-containment` |
| Shelter QA + fixes | `qa/shelter-complete-ad2f4dd` + round-27 repairs | S1/S3/S5/S6/T11; additive `t8-round27-contract` |
| Windows CI (initial) | `offline-acceptance.yml` `windows-v1-required` | Ubuntu/macOS smokes → `workflow_dispatch` only |

## Round 27 → 28 (this consolidation)

| Change | Status |
|--------|--------|
| `qa/c1-r22-food` (frozen independent) | **Added** from `agents/cursor-v1-survival-release-r24` @ `860fd7e` |
| `qa/c1-r24-survival-release` (additive contracts) | **Added** — not a replacement for c1-r22 |
| `docs/HUNTING_V1_SCOPE.md`, `docs/ci/WINDOWS_REQUIRED_CI_PROPOSAL.md` | **Added** |
| `tools/ci/classify-action-audit.mjs` + `run-action-audit-with-adjudication.sh` | **New** — historical failures visible; blockers only on `RELEASE_BLOCKER` |
| Windows CI completeness | **Updated** — full `pnpm test`, `test:security`, `test:ai` on Windows required job |
| `filesystem-safety.yml` | **Windows required**; ubuntu/macos dispatch-only |
| `qa/shelter-complete-qa/scripts/prepare-baseline-worktree.*` | **New** — auto `QA_BASE_WT` for T3 matrix |
| `scripts/verify-windows-v1.ps1` | **Extended** — r24, shelter contract slice, containment, adjudicated action-audit |

## Survival-release branch reconciliation (`860fd7e`)

| Item | Round 28 disposition |
|------|----------------------|
| `hunt-capability.ts`, `failure-backoff`, planner loops | **Already in round26/27** — superseded by Codex capability-aware path |
| `combat.ts` early `collectHuntDrop` refuse | **Integrated** (round26) |
| `qa/c1-r22-food` byte manifest | **Added** — preserve independent adjudication |
| `qa/c1-r24-survival-release` | **Added** — current-contract food/construction/hunt gate |
| Draft `windows-v1-required.yml` | **Superseded** by unified `offline-acceptance.yml` job |
| Duplicate shelter overlay | **Not imported** — round-27 kit is authoritative |

## Explicitly not duplicated (owner agents)

| Workstream | Owner |
|------------|--------|
| Native Windows C1–C4 containment | Claude 2 |
| Modern action-audit code repairs | Antigravity |
| Independent acceptance runner ownership | Claude 1 |
| Hunting attribution / production hunt | **Deferred** ([#51](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890)) |

## Verification entry points

- **Hosted:** `Windows V1 hosted acceptance (required)` + `Windows filesystem safety (required)` — see [docs/ci/RULESET_WINDOWS_V1.md](./ci/RULESET_WINDOWS_V1.md)
- **Native one-command:** `pwsh -File scripts/verify-windows-v1.ps1 -ExpectedSha <sha>` (optional `-FullWorkspace`, `-EvidenceBundles`)