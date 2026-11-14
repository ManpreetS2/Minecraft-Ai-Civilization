# Independent QA of frozen Round 4 provider-safety stack (PR #145 to #148)

QA only. OFFLINE: simulated transports, the repo's socket/DNS guard, synthetic sentinel keys. No paid API calls, no secrets, no Paper, no merges, no production edits. Ordinary assertions only (no `it.fails`, no skip).

## Verdict

**CHANGES REQUIRED (narrow) for M4 `f1a213075c41e502954106b755211aa0c9e34c01`.**
**All claimed safety repairs are independently verified.** The blockers are one red test in the full-repo suite and handoff text that overclaims. Neither is a production-logic defect.

**Codex may treat the stack as provisionally ready for review** (reviewing the safety logic at the M4 head). It is **not** ready to merge, and not ready for any live or paid use, until the two blockers below are cleared.

## Exact SHAs tested

| PR | Branch | Head (verified by `gh pr view` and `git ls-remote`) |
|---|---|---|
| #145 M1 | `fix/r4-m1-credential-model` | `84a293cd4b3927136c36f547e375d19af93f2e23` |
| #146 M2 | `fix/r4-m2-budget-integrity` | `8d9a99e12861d07b41c135971eeafa69c7f14d60` |
| #147 M3 | `fix/r4-m3-preflight-provenance` | `94d3db12727c0d9e5b9d8f2b39954fcc63f1dc77` |
| #148 M4 | `fix/r4-m4-provider-integration` | `f1a213075c41e502954106b755211aa0c9e34c01` |

I first tested `dd52c43`. The owner then re-froze M4 at `f1a2130`, and **all results below are at `f1a2130`**. The `dd52c43..f1a2130` delta is three test files only (credential-format-valid stubs plus one `transport: "simulated"` expectation); no non-test file under `packages/` differs between M3 (`94d3db1`) and M4 (the only other post-M3 production-path change is `scripts/provider-preflight.ts`, the fake-live fix). Pre-repair base: PR #98 `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99`.

## Blockers (both narrow)

1. **`pnpm test` is red at M4.** `apps/orchestrator/src/pr48-review-escapes.test.ts > refuses shared resolved credential values across GPT citizens` fails: 1 failed, 2565 passed, 1 skipped (2567), 216/217 files. The test's stub secret `"same-synthetic-secret"` is now rejected by the D1 format guard before the shared-credential check runs. **Production behaviour is fine**: with a format-valid stub (`sk-proj-same-synthetic-secret-0000`) the same test passes 4/4, so the shared-credential refusal still fires. The same test passes 4/4 on the base `2b7f1e1`, so this is a regression from the stack. Fix: change that one stub. The "AI-suite alignment" commit `f1a2130` missed it because the file is only in the full `pnpm test`, not in `test:ai` or `test:security`.
2. **Handoff overclaims** (`experiments/gate-a-provider-readiness/docs/PROVIDER_INTEGRATION_HANDOFF.md`): says "READY FOR AUDIT ... 100% passing tests" (false while blocker 1 stands); names a merge branch `fix/gate-a-provider-safety-round4` that does not exist (the stack is `fix/r4-m1..m4`, PRs #145 to #148) and lists M4 as "Current commit" with no SHA; says the registry constructor "now requires `gate`", but the gate is optional when `allowPaidRequests` is false (my probe C1 builds a registry without one).

## Claimed fixes: independent re-verification (not assuming Round 2)

| Prior defect | Result at `f1a2130` | Evidence |
|---|---|---|
| **#107 D1** credential format | **CLOSED.** GPT refuses 19 bad shapes and Claude refuses 9, in the registry that actually sends. Refusal happens before any egress and the error never echoes the secret. The direct `assertOpenAiConfig` path is also guarded. | C1: 35 tests; negative control: 30 fail on base |
| **#107 D2** model identity | **CLOSED as scoped** (a different served model fails closed with a hold and nothing further is sent). 3 accepted and 16 refused variants, including `-mini`, `-preview`, `20240806`, `2024-8-6`, whitespace, case, and a regex-special assigned model. Claude path strict-equal. **Gap outside D2's original scope: see R1/R1b/R2.** | C2: 21 tests; 11 fail on base |
| **#108 B1/B2** usage subset relations | **CLOSED** for the Responses field names: 11 impossible shapes (cached>input, reasoning>output, negative, fractional, string, unsafe-int, boolean, object) all fail closed with a hold; 4 boundary controls accepted. **Gap: R3 (alias field names).** | C3: 15 tests; 11 fail on base |
| **#108 B3** lost citizen record | **CLOSED** for record deleted, count zeroed, spend zeroed, roster shrunk; controls for envelope-deleted, envelope-lagging-crash, corrupt file, and closure carried across a different run id. **Gap: R4 (envelope hold not reconciled), R5 (documented limit).** | C4: 12 tests; 7 fail on base |
| **#110** simulated-evidence provenance | **CLOSED.** The freshly generated receipts carry `sourceSha == git rev-parse HEAD`, `environment/mode: "offline-simulated"`, and `syntheticFixtures: true`; zero network attempts under the guard. Gaps: R6 to R8. | Fresh run in `evidence/` |
| **#122** preflight / rehearsal | **CLOSED.** Default exits 1 `NOT_APPROVED`; `--fake-live` exits 1, `NOT_READY`, `syntheticFixtures: true`, `mode: "offline-simulated"`, fixture key never echoed, zero network attempts; rehearsal CLI exits 0, 9/9 phases. | N3 and CLI runs |

**The earlier red-by-design QA tests were not weakened.** Diffing the Round 4 tree against the original QA branches (#107 `7713c41`, #108 `69b0072`, #110 `a131263`, #122 `831f8ce`): `verify-pr98`, `superseded-expectations`, `budget-lifecycle`, and every `[RED]` preflight and rehearsal test are **byte-identical** and now pass. The only edits are (a) N3 rewritten to a **stricter** assertion (non-zero exit, `ready:false`, `syntheticFixtures:true`, `mode` offline-simulated); (b) a Windows `cmd.exe` spawn branch (not exercised on this darwin run); (c) an empty-catch lint fix.

**Negative control.** The identical probe file run against the pre-repair base `2b7f1e1` fails 64 of 89 (30 D1, 11 D2, 11 B1/B2, 7 B3, 5 residual), so the probes discriminate. At `f1a2130` all 83 closure probes pass.

## Commands and counts (all at `f1a2130`; node v22.12.0, pnpm 10.16.0)

| Command | Result |
|---|---|
| `pnpm vitest run --config qa/gate-a-provider-98/vitest.config.ts` | **36/36** (3 files) |
| `pnpm vitest run --config qa/gate-a-provider-117/vitest.config.ts` | **42/42** (2 files) |
| `pnpm vitest run --config qa/gate-a-citizens/vitest.config.ts` | **14/14** |
| `pnpm vitest run --config qa/provider-safety/vitest.config.ts` | **10/10** |
| `pnpm vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts` | **30/30** (3 files) |
| `pnpm test:ai` | **524/524** (20 files) |
| `pnpm test:security` | **358/358** (21 files) |
| `pnpm test` (full repo) | **2565 pass, 1 FAIL, 1 skipped** of 2567 (blocker 1) |
| `pnpm typecheck`, `pnpm lint`, `pnpm build` | exit 0 / 0 / 0 |
| Handoff section 7 commands, verbatim | steps 4/5/6/9/10/11: 47/47, 36/36, 9/9, 32/32, 42/42, 14/14; step 7 default exit 1 `NOT_APPROVED`, `--fake-live` exit 1 `NOT_READY`; step 8 exit 0, 9/9 |
| **This PR:** `pnpm vitest run --config qa/gate-a-provider-r4/vitest.config.ts` | **89 tests: 84 pass, 5 red by design** (all in the `[RESIDUAL]` block) |
| Legacy `qa/gate-a-provider` (not in `pnpm test`) | 8 red of 121; base `2b7f1e1` is already 7 red of 110. Seven are the obsolete #87 characterisations that `SUPERSEDED.md` says to retire; the eighth is `GAP-LOW`, which `SUPERSEDED.md` said to convert once D1 is fixed. **Housekeeping, not a regression.** |
| Per-PR full `pnpm test` | **M1 and M2: 170 fail each** (credential guard vs unaligned stubs, 15 files); **M3: 6 fail**; **M4: 1 fail**. Individual PRs #145 to #147 are not green on their own; review the stack at M4. |

Raw outputs are in `evidence/`.

## Residual risks (not blockers for provisional review; fix or accept before live)

Each is a `[RESIDUAL]` test in `r4-independent.test.ts` stating the desired behaviour; red means open.

| ID | Risk | Severity |
|---|---|---|
| R1/R1b | OpenAI path: a 200 response with **no `model`** (or a non-string `model`) skips the identity check silently. The Claude path closes on the same input. D2 is closed as scoped, but identity is only enforced when the provider volunteers it. | Low to medium |
| R2 | Snapshot suffix `\d{4}-\d{2}-\d{2}` accepts calendar-impossible dates (`gpt-4o-2024-99-99`). | Low |
| R3 | `readUsage` accepts `prompt_tokens` / `completion_tokens` aliases but applies the cached/reasoning subset checks only to the `input_tokens_details` / `output_tokens_details` names. | Low |
| R4 | B3 compares envelope requests and spend, not `heldUsd`, against citizen records; an envelope hold larger than the citizens' holds starts silently. (`closedReason` is still restored, which limits impact.) | Low |
| R5 | B3 cannot detect loss when the envelope **and** a citizen record are deleted together. Protect the store file. Characterised as passing. | Documented limit |
| R6 | `isSyntheticOffline` skips the format check for `synthetic-*` secrets. Bounded: needs an injected `fetchImpl`, `allowPaidRequests=false`, and is refused once paid requests are allowed (C1 test). | Low |
| R7 | `SOURCE_SHA` env var overrides `sourceSha` with any 40-hex value, and a dirty working tree still reports plain `HEAD`. Provenance is operator-assertable, not tamper-evident. | Low |
| R8 | Rehearsal summary fields are named `totalPaidRequestsSent` / `totalSpendUsd` (14 / $0.00112) for **simulated** traffic; per-phase `transport: "simulated_mock"` is present only on phase 3 (top-level markers cover the file). | Low (wording) |
| R9 | The `--fake-live` NOT_READY override lives in the CLI wrapper; the library `validateProviderReadinessPreflight` still returns `ready:true` for the same fixtures. `--config` can never reach READY (no session store in JSON), which is safe. | Low |
| R10 | `pnpm provider:rehearsal` overwrites the tracked `rehearsal-receipts.json` by default; the committed copy therefore names `cb0c296`, not the head. | Info |

**Not covered:** live providers, Paper, real network behaviour, Claude usage subset semantics beyond the existing controls, Windows spawn branches (darwin only), concurrent multi-process writers to the JSON store.

## Reproduce

```
git checkout f1a213075c41e502954106b755211aa0c9e34c01 && pnpm install --frozen-lockfile
pnpm test                                                                   # expect exactly 1 failure (blocker 1)
pnpm vitest run --config qa/gate-a-provider-r4/vitest.config.ts             # this PR: 84 pass / 5 residual red
```
