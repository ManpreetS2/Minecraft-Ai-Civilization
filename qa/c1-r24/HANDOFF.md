# Claude 1 continuation handoff (written 2026-12-03)

## Role and constraints
Independent software acceptance authority for `ManpreetS2/Minecraft-Ai-Civilization-windows-backup`. QA only: no production edits, no rewritten historical assertions, preserve failed runs. No live Minecraft/Paper, paid inference, protected merges or security bypasses. No Windows or live acceptance claimed from macOS. Windows 11 is the sole release platform. Don't poll GitHub or launch agents. Use only GitHub, local files, terminal, test tools and technical docs. Never put the owner's personal details in outside requests. Don't modify or prune other agents' worktrees; no bare `git stash`.

## Branch and pins
- QA branch `qa/c1-r24-acceptance` on the `windows-backup` remote. This file is on its tip (`git log -1`).
- QA commit used for the Round 26 and Round 27 runs: `f67e8ddc72a70ab960fee63295fb780a904d7cf1`.
- Historical QA sources unchanged since `8c6e984faef0e6a1194a517ab57632e550b1562c`.
- Owner hunting waiver sha256 `728b3e3a1ed2544e3b9bda0966271822a276112e481334a5b6e0b339b5541b8d` (`evidence/owner-scope-adjudication-hunting.md`; #51 comment 7401557890).

## Run it
`node qa/c1-r24/run-acceptance.mjs <40-hex-sha> --qa <qa-sha> --waiver qa/c1-r24/evidence/owner-scope-adjudication-hunting.md --out <dir>`
from a checkout of the QA branch. About 10–15 minutes. Exit 0 PASS (Windows only), 1 changes required or incomplete, 2 blocked, 3 QA integrity, 4 clean on non-Windows. Keep TMPDIR short on macOS. If tests or `matrix.json`/`evaluate.mjs` change, regenerate `BYTE-MANIFEST.txt` with `git hash-object` over the 23 listed files. Evidence logs need `git add -f`; strip home and temp paths before publishing.

## Candidate status
| SHA | round | verdict |
|---|---|---|
| `fd459ae` | 25 | CHANGES REQUIRED (XS-4, action-audit) |
| `8d21d85` | 26 | CHANGES REQUIRED (XS-4, action-audit) |
| `7ba954741b4e29357fd33f6f94d86a58958fb9eb` | 27 | see ROUND27.md if present; otherwise not yet judged |

## Unresolved defects and gaps
1. XS-4: failing owned shelter overrides the model's choice (REPORT.md).
2. `qa/action-audit` red, six tests; needs a published reconciliation, including a late-ingot truthfulness successor.
3. `scripts/verify-windows-v1.ps1`: accepts reds by name, never runs R24 (can report gates passed with XS-4 red), line-ending risk, full workspace optional.
4. No native Windows run of this QA; hosted required Windows job not yet seen green.
5. Non-blocking: items under "Non-blocking observations" in REPORT.md.

## Remaining campaign responsibilities
- Judge the newest integrated SHA (Round 27 or later) with the pinned runner; add new failures to `ADJUDICATIONS.md` only with exact assertion, property, classification and successors.
- For Round 27 also review the new shelter claim/validator changes, containment stack, `windows-v1-required` CI job and its hosted result.
- Run or verify a native Windows run of `run-acceptance.mjs` on the final SHA before any PASS.
- Coordinate action-audit reconciliation with Antigravity through its published report.
- Post verdicts to #51 and #181; security findings to #191.

## Owners
Codex integration (Cursor recovered its checkpoint and leads Round 27), Cursor survival, Claude 2 Windows containment, Antigravity security/provider/action-audit, Claude 1 acceptance.
