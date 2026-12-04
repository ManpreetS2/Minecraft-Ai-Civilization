# Independent acceptance report — Round 26 (and Round 25)

**Verdict for `8d21d85be3878526ea72487a53697ededc8ef4e8` (`integration/v1-round26`): CHANGES REQUIRED.**

Offline evidence with scripted model transports and a simulated world. Host: macOS (darwin 25.6.0, Node 22.12.0 x64, pnpm 10.16.0). Windows is the sole release platform, so this is supplementary evidence: **no native Windows acceptance has been performed by this reviewer**, and nothing here is live Minecraft or paid-inference evidence. Both blockers are defects regardless of host.

`integration/v1-round25` (`fd459ae`) gave identical counts and the same two blockers. Round 26 differs from it only in `docs/WINDOWS_V1_ACCEPTANCE.md` and `scripts/verify-windows-v1.ps1`.

## Reproduce

QA branch `qa/c1-r24-acceptance`; the tested run used QA commit `f67e8ddc72a70ab960fee63295fb780a904d7cf1`. See `ACCEPTANCE.md`. Sanitized raw outputs: `evidence/8d21d85/`, `evidence/fd459ae/`. `evidence/8d21d85-interrupted/` is a first Round 26 attempt cut off by a tool-server restart during `pnpm test`; it carries no verdict. Raw logs of the earlier `debe6f3`, `42a0faf` and `fb2a008` runs were lost in a machine reboot and are not published.

Byte identity: `qa/c1-r22-food/BYTE-MANIFEST.txt` 10/10 and `qa/c1-r24/BYTE-MANIFEST.txt` 23/23 files identical in the tested tree.

## Test matrix (`8d21d85`)

| gate / suite | result |
|---|---|
| install, native `better-sqlite3`, typecheck, lint | exit 0 |
| `pnpm test --maxWorkers=2` | 238 files; 2835 passed, 1 skipped |
| `pnpm test:security` | 21 files; 359 passed |
| `qa/action-audit` | **71/77, 6 red — blocker** |
| R17 food review | 19/23; A3, B4, C1, D1 adjudicated |
| R18 probes | 17/21; H3, K1, K4, O-a adjudicated |
| R21 acceptance | 33/33 |
| R22 acceptance | 20/23; HUNT-7 adjudicated; HUNT-PROD-1/2 **DEFERRED / NOT IMPLEMENTED** (not passes); HUNT-8 passed |
| R24 acceptance | **29/30; XS-4 red — blocker** |

Adjudications: `ADJUDICATIONS.md`. Owner hunting decision: `evidence/owner-scope-adjudication-hunting.md`.

## Release blockers

### 1. XS-4 — a failing owned shelter permanently overrides the citizen's model choice

Community mode, production `AgentManager`, a citizen owns a `STARTER_SHELTER` project whose build fails. Over 12 ticks the model asks for `gather_food`.

Observed: `buildShelter[planner]:BLOCK_NOT_FOUND` 12/12, nothing placed, while 12/12 prompts report the build failure. The model sees the failure and answers, and its answer never runs.

Location (read on `debe6f3`): in `packages/agent-core/src/planner.ts` both the owned-shelter resume branch and `if (corrective && !emergency) return corrective;` return before model proposals are considered. A throwaway local edit gating both on the absence of a model goal made XS-4 pass (12/12 `gatherFood[llm]`); it shows the test is satisfiable and is not a proposed patch. The same scenario on `0027517` ran the model's choice 12/12, so this is a regression from the Round 22 shelter integration.

Minimal repair requirement: a repeatedly failing owned-shelter resume must back off or yield so the model's choice and other survival alternatives can execute. The hunger reflex and shelter resumption on the same site (XS-5) must keep passing.

### 2. The action-audit gate is red

Six reds, each analysed in `ADJUDICATIONS.md`: a stale call-site coverage table; two smelt successes built on a `FakeFurnace` that consumes neither input nor inventory; a source-string fact; two hunting assertions outdated by the refusal contract (including AUD-H1). I found no production safety regression behind them, but a red required gate is not accepted by name.

Minimal repair requirement: the audit owner publishes a reviewed reconciliation with replacement tests, including a successor for "an ingot moved before a late cancellation is reported truthfully" (my suites do not cover it), and the required Windows job goes green with it.

## What passed (offline)

- Hunting: H24-1..11. No attack without attributable collection on direct, reflex, planner or model paths; no repeated unsupported selection (0 refusals in 24 ticks, including reconnect); berries still gathered and eaten; capable-fixture hunt, abort and supersession hold.
- Cooking: R21 33/33, BO22-1/2/3, CK-1..4 (bounded retries per furnace, alternative furnace, restart, cooking resumes).
- Cross-feature: no teammate refusal loop (XS-1/2), hunger interrupts shelter then resumes (XS-5), cancelled and failed actions reach the next prompt, forged success ignored, restart keeps persistence private and refuses the revoked approval, no COMPLETE with holes (XF-1..4), shared and per-citizen accounting and conservation for 1/2/4 citizens (XG-1/2).

## Non-blocking observations

- Direct skill-level `smeltItem` calls do not require `mayUse`; a grant revoked mid-cook leaves the teammate's items in the furnace; the furnace lock is in-process only; no production code registers a community furnace asset (last point checked on `debe6f3`).
- A departed owner's community project stays orphaned; another member's build request gets `ACCESS_DENIED`. No takeover contract exists.
- XS-1/2 teammates mostly idle (`observeNearby`) instead of contributing.

## Windows readiness (script and workflow reading; not executed on Windows)

`scripts/verify-windows-v1.ps1` at `8d21d85`:

- Fixed in Round 26: HUNT-PROD-1/2 are reported `DEFERRED_NOT_IMPLEMENTED`; HUNT-8 must pass.
- Historical reds are accepted by test name only; failure text and successors are not checked, so a different regression under the same name would pass.
- It overlays QA `8c6e984` and never runs R24. With its present rules it can report `OFFLINE_GATES_PASSED_WITH_APPROVED_SCOPE_DEFERRAL` while XS-4 fails. **That status is not independent acceptance.**
- All six action-audit reds, including AUD-H1, are accepted by name without published replacements.
- Line endings: a `core.autocrlf=true` archive simulated on macOS mismatched 8 of the non-R17 manifest files, so on a default Git for Windows setup the byte check would likely fail closed. Not proven on Windows; use `core.autocrlf=false`.
- Full workspace tests run only with `-FullWorkspace`.

CI: Round 25's workflow ran full tests only on Ubuntu and did not trigger on `integration/v1-round*`. Hosted Windows run 47266375037 (`6a5860c`) failed at the QA step on five action-audit reds, skipping the offline 1v1/2v2 steps.

Outstanding for release: both blockers; a native Windows run of `run-acceptance.mjs` on the final SHA; a green required hosted Windows job; native containment and runtime-launcher evidence (Claude 2). Live trials remain unauthorized.
