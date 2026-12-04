# Native Windows V1 offline verification

Windows is the primary test platform. Run the offline functional checks on the exact candidate SHA published on [#51](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51). macOS is for development. Physical Minecraft stays `NOT_PROVEN` throughout these runs.

## Prepare the Windows PC

- Use a standard Windows user on a Windows 10/11 PC, a clean disposable checkout on local NTFS, and a local NTFS `%TEMP%`. Use a short checkout path under your user profile, outside a synchronized folder, WSL, a network share or any real Minecraft world directory. Keep Paper stopped for this run.
- Install Git for Windows, PowerShell 7.4 or later, and Windows Node **22.17.1**, matching CI. The CI comparison is x64. On Windows ARM, record the actual OS and Node architectures, including x64 emulation if used. The containment experiment also calls the built-in Windows PowerShell 5.1, `cmd.exe`, `icacls.exe`, and `whoami.exe`. [Git for Windows](https://gitforwindows.org/) · [PowerShell installation](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-windows) · [Node 22.17.1 archives](https://nodejs.org/en/blog/release/v22.17.1)
- Install **pnpm 10.16.0**, matching Offline Acceptance Verification. Filesystem Safety currently uses **10.13.1**. For an exact comparison with that hosted workflow, record and run its pin in a separate log. Dependency installation needs registry access or a complete trusted local pnpm store. The verification commands use simulated bodies and providers. [Offline workflow](../.github/workflows/offline-acceptance.yml) · [Filesystem workflow](../.github/workflows/filesystem-safety.yml)
- If the locked `better-sqlite3` binary cannot load and installation falls back to a native build, use Python and Visual Studio Build Tools with Desktop development with C++ and the Windows SDK. Re-run the frozen install or `pnpm.cmd rebuild better-sqlite3` as appropriate for that installation, and capture the original failure and fix. Treat an unresolved addon load failure as an environment blocker. [node-gyp Windows prerequisites](https://github.com/nodejs/node-gyp#on-windows)

Use a clean checkout without project `.env` files or real provider credentials. The runner scopes its environment changes to the process and restores them when it finishes. It performs a real in-memory SQLite open before scoring test results.

## Run the offline lane

From PowerShell 7 in a local NTFS directory:

```powershell
npm.cmd install --global pnpm@10.16.0
git clone -c core.autocrlf=false --branch integration/v1-round28 https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup.git civ-win-v1
Set-Location civ-win-v1
$sha = '<full candidate SHA from #51 / composition ledger>'
git switch --detach $sha
git rev-parse HEAD
git status --short
pwsh -NoProfile -File .\scripts\verify-windows-v1.ps1 -ExpectedSha $sha -FullWorkspace
$LASTEXITCODE
```

Use Git, GitHub read access for the pinned QA branch, and the Windows `tar.exe` utility. The clone keeps raw LF bytes for independent assertions. The runner checks the candidate SHA and clean tree, installs the frozen dependency graph, and loads the native SQLite addon before executing offline checks. It archives the missing independent suites from `8c6e984faef0e6a1194a517ab57632e550b1562c`, validates the historical manifest, and removes the temporary QA overlay.

The printed `%TEMP%\civ-v1-win-*` directory contains `summary.json`, command logs, Vitest JSON, and roster receipts. `functionalStatus` describes functional checks. `releaseStatus` and each independent result report mandatory failures and separately label historical assertions. Exit 1 covers prerequisite failure or a blocked release gate, even after functional tests pass. Exit 2 on a non-Windows host means `NOT_RUN`. Native OS containment, hosted CI, and physical Minecraft remain separate evidence lanes.

Use `-EvidenceBundles` with the same script if you also want the existing provenance-recorded 2/4-citizen scenarios and structural verifier. Bundles go to a fresh ignored directory under `artifacts/v1`, referenced by the summary. The journal CLI and verifier consume only the disposable bundles. The 1-citizen mode is exercised by the demo and runtime tests.

### Direct commands and expected results

After the frozen install, these are the roster commands used by the script:

```powershell
pnpm.cmd --filter @civ/orchestrator v1:demo -- --mode one_citizen
pnpm.cmd --filter @civ/orchestrator v1:demo -- --mode one_v_one
pnpm.cmd --filter @civ/orchestrator v1:demo -- --mode two_v_two
```

Expect exit 0 per mode. Rosters contain Atlas, one GPT plus one Claude, and two GPT plus two Claude respectively. Every citizen starts with an empty inventory, picks up berries, improves its observed hunger and makes at least one scripted request. Receipts must say `offline_simulated`, `NOT_PROVEN`, and zero actual paid requests.

For manual reproduction, these commands cover the same key suites. The runner adds JSON reporting, worker limits, and the filesystem workflow's 60-second default test and hook timeouts.

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd exec vitest run apps/orchestrator/src/construction-path-isolation.test.ts apps/orchestrator/src/construction-experiment-guard.test.ts apps/orchestrator/src/construction-live-boundaries.test.ts apps/orchestrator/src/off13-qa39-regressions.test.ts apps/orchestrator/src/runtime-sqlite-launch.test.ts --testTimeout=60000 --hookTimeout=60000
pnpm.cmd exec vitest run v1-demo-entrypoint v1-offline-demo independent-offline-runtime planner-food-backoff approval-journal owner-stop-recovery provider-durable-revocation
pnpm.cmd test:v1
pnpm.cmd exec vitest run -c qa/c1-r17-food/vitest.config.ts
pnpm.cmd exec vitest run -c qa/action-audit/vitest.config.ts
pnpm.cmd exec tsc -p qa/action-audit/tsconfig.json
pnpm.cmd test --maxWorkers=2 --testTimeout=60000 --hookTimeout=60000
pnpm.cmd typecheck
pnpm.cmd typecheck:tools
pnpm.cmd lint
```

Round 20's macOS development baseline was 2,788 workspace tests with one Windows-only skip, 228 V1 tests, 23 food-security tests and 77 action-audit tests. Record the actual Windows result and each applicable skip. In particular, the Windows 8.3 case in `off13-qa39-regressions.test.ts` returns early when Windows provides no alias. A green file or zero skipped tests cannot establish that this particular control ran.

## What the evidence covers

| Control | Existing coverage | Scope and gaps |
| --- | --- | --- |
| Path identity and NTFS aliases | Construction guards test native junctions, dangling and nested reparse links, main and sidecar hardlinks, protected ancestor replacement, case aliases and Windows path parsing. An 8.3 check exists. | Record the filesystem and whether a real short alias was available. UNC/device spellings are checked lexically. No remote share is needed. |
| SQLite production refusal | `runtime-sqlite-launch.test.ts` observes refusal before the real constructor or sidecar creation and checks memory and disposable restart controls. | [#20](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/20) remains open. A preflight or read-only FD check does not constrain the later filename open and sidecars under an OS boundary. |
| Offline process and authorization | The roster tests use real manager instances, separate citizen state, scripted transports, a shared request ceiling, durable stop/reopen, and active-action cancellation. Approval-journal tests exercise a separate Node child against the fixture store. | This proves application behavior. The Vitest socket guard and injected fakes do not establish AppContainer restrictions or NTFS access denial by a restricted token. Some persistence errors are injected by the tests. |
| AppContainer, ACL, and restricted process | Separate [#20 experiment](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/tree/9c80ed1e9eb3e954fdf0c0ded089b7baefdf2174/qa/issue20-sqlite-containment-poc) has native tests for WAL, DACL and Low IL, worker SID and privileges, link and boundary replacement, controlled loopback denial, and crash/reopen. | Run on a real Windows host in its own clone. Missing tokens, `authz: NOT_TESTED`, missing short aliases or nondiscriminating negative controls are evidence gaps. This lane is absent from the Round 20 app. |
| Hosted Windows checks | `filesystem-safety.yml` and `offline-acceptance.yml` both have Windows jobs. | The jobs checked on the controlled lane at `386df9c` had zero steps, and a Windows annotation cites billing/spending. A local result does not satisfy these hosted checks. [#194](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/194) · [Filesystem run](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/actions/runs/43548134130) · [Acceptance run](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/actions/runs/43548134136) |

Missing acceptance coverage:

- A production-shaped SQLite integration test under a reviewed restricted worker. It must exercise the actual filename open, sidecars, denied protected paths, ancestor replacement and restart using disposable fixtures. The current application refusal test and separate worker experiment cover different parts of that boundary.
- Explicit execution evidence for Windows 8.3 alias controls on a volume that produces a distinct short path. The general guard suite's early return should eventually be reported as a skip or `NOT_TESTED`.
- A native NTFS DACL denial test for the durable provider session store. The existing injected permission errors verify fail-closed accounting logic, while the separate experiment verifies filesystem denials against its own fake SQLite boundary.

## Optional separate native containment experiment

Run this only as a disposable #20 test. Use a second clone on local NTFS and a standard user. The existing experiment creates and removes AppContainer profiles and sets DACL and integrity labels on its fake fixture only. The experiment's launcher uses a process-scoped PowerShell execution-policy option for its own child. Follow your PC's policy if it restricts the launcher. Keep the cloned source and temp fixtures away from production paths.

```powershell
git clone --branch experiments/issue20-sqlite-containment-poc https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup.git civ-issue20-win
Set-Location civ-issue20-win
git switch --detach 9c80ed1e9eb3e954fdf0c0ded089b7baefdf2174
git rev-parse HEAD
Set-Location qa/issue20-sqlite-containment-poc
powershell.exe -NoProfile -File .\scripts\run-windows-suite.ps1
$LASTEXITCODE
```

Use the experiment's fresh transcript, probe and Vitest JSON under `evidence/`. Require a current JSON report and inspect all ten native controls individually. If the wrapper did not produce a report, run the diagnostic suite directly in the same prepared clone:

```powershell
pnpm.cmd exec vitest run --config vitest.config.ts test/windows-containment.test.ts --reporter=default --reporter=json --outputFile.json=evidence/windows-native-vitest.json
$LASTEXITCODE
```

Record the AppContainer SID, Low IL, privileges, Authz status, NTFS fixture and alias availability, unrestricted controls, protected fake hash comparisons, and crash/reopen outcomes. If the AppContainer startup probe fails, retain `CONTAINMENT_SANDBOX_UNSUPPORTED` as the result. If an 8.3 name cannot be created on the fixture volume, record that control as `NOT_TESTED`. Do not change host alias policy to turn a skip into green. Verify that the unrestricted loopback control connects before treating worker denial as network-isolation evidence. [Experiment handoff](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/blob/9c80ed1e9eb3e954fdf0c0ded089b7baefdf2174/qa/issue20-sqlite-containment-poc/evidence/windows-HANDOFF.md)

Even a successful native experiment proves only the disposable worker. Still missing are independent replay and proof that the actual runtime SQLite constructor, sidecars, ancestor replacement and restart are covered by a reviewed OS boundary. Live launch remains fail-closed. Hosted validation remains pending until the billing issue is resolved and required jobs with actual steps run against the exact intended source. Pushing the preparation branch does not trigger either workflow. Offline Acceptance Verification supports manual dispatch. Filesystem Safety on this source has only push and filtered pull-request triggers. Use the repository’s normal authorized CI lane for that check and verify its recorded head SHA. Do not merge into a protected branch to trigger checks.

For the handoff on #51, report the two exact SHAs separately if you ran both lanes, Windows version, OS and Node architecture, Node/pnpm versions, native addon load, exit codes, counts, skips and outstanding controls. Share only relevant logs or receipts after removing personal paths or account details. Retain full originals locally for review.

Claude 2’s published [Issue #20 contract](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/blob/6a5860ca47e7daa20a52fafd341f9080afb48401/docs/ISSUE20_WINDOWS_CONTAINMENT_CONTRACT.md) distinguishes the containment test lane from the actual runtime launcher. The candidate requires native evidence for that runtime boundary before Gate A.

The owner deferred production animal hunting for initial V1 and its prerequisite 1v1 trial. The runner retains unchanged HUNT-PROD-1/2 failures as `DEFERRED_NOT_IMPLEMENTED`. It requires HUNT-8 to pass and reports HUNT-7 as a historical characterization. Attributed fixture controls and all other applicable safety gates remain required. [Owner decision](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890)
