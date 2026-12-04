# V1 offline acceptance contract (supersedes qa/c1-r22-food/ACCEPTANCE.md)

Windows 11 is the only release platform (owner directive). Run natively in PowerShell from a clone; no bash, WSL or Docker:

    git fetch windows-backup
    git -c core.autocrlf=false worktree add --detach ..\c1-qa windows-backup/qa/c1-r24-acceptance
    node ..\c1-qa\qa\c1-r24\run-acceptance.mjs <40-hex-candidate> --waiver ..\c1-qa\qa\c1-r24\evidence\owner-scope-adjudication-hunting.md

A macOS or Linux run is supplementary: it can report CHANGES REQUIRED for platform-independent defects, never PASS. A failure specific to macOS or Linux is not a release blocker.
**The runner has not yet been executed on Windows.**

PASS FOR PROVISIONAL OFFLINE ACCEPTANCE requires all of:
1. gates on the pristine candidate exit 0: typecheck, lint, `pnpm test --maxWorkers=2`, `pnpm test:security`, `qa/action-audit`;
2. QA bytes match both manifests; production sources unchanged by the run;
3. suite totals exactly as in `matrix.json`; R21 33/33; every test green except reds adjudicated in `matrix.json` with all successors green;
4. HUNT-8 and H24-1..11 green (zero attacks without capability; at most 3 capability refusals in 24 ticks; supported food and capable-fixture hunting still work);
5. HUNT-PROD-1/2: reported DEFERRED / NOT IMPLEMENTED under the owner decision.

Not covered by any result of this runner: real Minecraft/Paper, real model providers, real physical survival or autonomy, 60-minute endurance, containment.
