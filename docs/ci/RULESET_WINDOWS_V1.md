# Windows V1 — required GitHub check migration (owner)

Cursor does **not** change branch protection. After `integration/v1-round28` is published, configure the ruleset to require:

| Workflow file | Job name (exact) | Platform |
|---------------|------------------|----------|
| `.github/workflows/offline-acceptance.yml` | **Windows V1 hosted acceptance (required)** | `windows-latest` |
| `.github/workflows/filesystem-safety.yml` | **Windows filesystem safety (required)** | `windows-latest` |

Demote or remove as **required**:

- `Cross-platform smoke (ubuntu-latest)` / `macos-latest` — now `workflow_dispatch` only
- `Full test verification (ubuntu-latest)` — now `workflow_dispatch` only
- Old three-OS `Offline validation` matrix — replaced by Windows job

Optional manual smokes remain via **Run workflow** on both workflows.

## Triggers

Release candidate branches matching `integration/v1-*` and `agents/cursor-lead-v1-*` push to these workflows.

## Billable runs

Pushing `integration/v1-round28` will enqueue Windows jobs automatically. No additional workflows were manually dispatched from this consolidation pass.