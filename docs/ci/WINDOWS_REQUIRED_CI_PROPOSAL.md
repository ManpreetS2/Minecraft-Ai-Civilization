# Windows-only required CI (proposal for Codex integration)

**Owner directive (2026-12-03):** Windows 11 is the sole **required** V1 acceptance platform. macOS/Linux are optional dev/supplementary; their failures are **not** release blockers.

## Goals

1. One **required** GitHub check on `windows-latest` per PR to `integration/*` and release branches.
2. Demote `ubuntu-latest` / `macos-latest` matrix jobs to `workflow_dispatch` (or optional) on existing workflows to save Actions minutes.
3. Keep platform-independent gates: typecheck, lint, `test:security`, offline scenarios, evidence verifier.
4. Do **not** weaken [#20](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/20) / [#194](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/194) controls.

## Proposed required job (implemented as draft workflow)

File: [`.github/workflows/windows-v1-required.yml`](../../.github/workflows/windows-v1-required.yml)

| Step | Purpose |
|------|---------|
| `pnpm install --frozen-lockfile` | Native `better-sqlite3` on Windows |
| `pnpm typecheck` + `pnpm lint` | Static gates |
| `pnpm test:security` | Authorization / provenance |
| R24 survival + hunt gate | Physical survival (Cursor) |
| `pnpm test --maxWorkers=2` | Full workspace (optional timeout budget) |
| `pnpm v1:offline` 2 + 4 + verifier | 1v1 / 2v2 offline bundles |

**Authoritative owner PC:** [`scripts/verify-windows-v1.ps1`](../scripts/verify-windows-v1.ps1) — stricter SHA, NTFS, Node 22.17.1, demo receipts.

## Redundant jobs to make optional (Codex)

| Current | Change |
|---------|--------|
| `offline-acceptance.yml` → `cross-platform-matrix` (3 OS) | Required: **Windows only**; mac/ubuntu → `workflow_dispatch` |
| `offline-acceptance.yml` → `full-test-suite` (ubuntu) | Merge into Windows required or manual |
| `filesystem-safety.yml` matrix (3 OS) | **Windows** required; others manual |

## Cursor / survival scope on Windows

Native runner must pass:

```powershell
node qa/c1-r24-survival-release/scripts/v1-hunt-gate-report.mjs
pnpm exec vitest run --config qa/c1-r24-survival-release/vitest.config.ts
pnpm exec vitest run packages/agent-core/src/hunt-capability-loop.test.ts
```

Mac dev results are **informational** only (see `qa/c1-r22-food/REPORT.md` historical note).

## Branch protection (Codex + owner)

Mark `windows-v1-required / V1 Windows acceptance` as required. Do not require `macos-latest` or `ubuntu-latest` for merge.