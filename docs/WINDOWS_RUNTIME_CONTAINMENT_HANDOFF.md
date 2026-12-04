# Windows production runtime containment handoff

The starting candidate is Round 26 at `8d21d85be3878526ea72487a53697ededc8ef4e8`. This branch follows the [C1–C5 contract at Claude 2's published source](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/blob/6a5860ca47e7daa20a52fafd341f9080afb48401/docs/ISSUE20_WINDOWS_CONTAINMENT_CONTRACT.md).

## Admission status

C2 defines the process-local attestation interface and rejects any caller-created object. No native implementation currently issues one. Both Windows and unsupported hosts refuse admission. A future reviewed bridge must query the current process token for the AppContainer SID and Low integrity, bind its launch identity and expected root to the launcher-enforced boundary, validate the root's native identity and policy, and confirm that the outside-create, outside-write and root-replacement controls discriminate. The launcher report is diagnostic data. It cannot issue a TypeScript attestation. The current branch does not execute denial probes against arbitrary caller-selected targets.

C3 routes a verified open through the actual `CivilizationStore` constructor. It performs portable checks for ordinary names, directory aliases, and single-link main and sidecar files. These checks do not recognize every NTFS reparse tag or prevent a replacement between validation and SQLite's open. C1 and native C2 must provide and verify the OS boundary at every open. There is no positive contained constructor run on this branch.

C4 defines one root-relative layout and prepares the actual durable cognition store under it. The factory requires an attestation before returning any paths or stores. It is a future composition seam. The live entrypoint still refuses before config, networking or persistence.

| Runtime persistence | Layout and current wiring |
| --- | --- |
| Civilization SQLite, citizen memory, events and project state | `civilization.sqlite` through the gated factory. Citizen memory uses the same manager store. |
| SQLite WAL, SHM, journal, migrations and reports | SQLite sidecars and migration backup/report siblings inherit the absolute database path. OS enforcement must cover creation and reopen. |
| Cognition routing and approval/revocation | `routing/citizens.json` plus its atomic temp, marker and approval journal siblings. The existing store preserves the accounting format and locks. |
| Session-isolation snapshots | Reserved `sessions/` directory. The current production manager has no separate snapshot writer to redirect. A contained composition must bind any enabled file adapter to this directory. |
| Logs | Reserved `logs/` directory. Current output uses stdout/stderr. Redirected or inherited handles must be opened and verified by C1. |
| Runtime evidence | Reserved `evidence/` directory for future contained sinks. Offline CLI and experiment evidence stays in its separate disposable lane. |

The factory refuses a conflicting `DATABASE_PATH` rather than copying or resetting a legacy store. The offline in-memory path and explicit disposable test fixtures are unaffected. C5 remains disabled.

## Verification

Run `pnpm exec vitest run --maxWorkers=2 runtime-containment runtime-sqlite-launch` for offline refusal, traversal, alias, link and layout checks. On native Windows, first use the [offline Windows runbook](WINDOWS_V1_ACCEPTANCE.md) against the published SHA. After C1 and the native C2 issuer are integrated and reviewed, run the contract's positive and negative controls through the actual runtime composition, including SQLite construction, migrate/backup, WAL restart, junction/reparse/ancestor replacement, hardlinks, outside writes, and job termination on revocation. A contained worker alone does not satisfy that lane. Native Windows and hosted CI remain unverified on this branch.
