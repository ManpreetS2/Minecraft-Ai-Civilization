# Independent audit of Gemini's provider preflight (PR #114) and two-citizen rehearsal (PR #117)

**Exact sources.** PR #114 `d76590738b8a2771dab1a2d4611cb811b6920420`; PR #117 `33e43b196a299d9b55c701868b6626e419fe5664`. All tests ran on the #117 tree, which contains #114.
**Ancestry (checked):** `#98 (2b7f1e1) → #106 (e5c10c2) → #114 (d765907) → #117 (33e43b1)`. Both candidates therefore inherit #98's provider code. The only production change on top of #98 is `packages/cognition/src/routing/preflight.ts` (+300) and a re-export; `citizen-registry.ts`, `openai-responses.ts` and the budget code are byte-identical to #98.
QA only, OFFLINE (simulated transports; CLI subprocesses run under a preload that records and blocks every network/DNS attempt, itself proved real by control N0). Synthetic sentinel secrets only. No credentials, paid calls, Paper, production edits or merges.

## Verdicts
| Candidate | Verdict |
|---|---|
| **#114 `d765907`** (provider preflight) | **CHANGES REQUIRED (narrow).** Its core is sound: zero network, default deny, credential-format rejection, expiry boundary, model allowlist, revocation drill. It reports READY in cases it should not, echoes a secret in one mistake case, and its check is not enforced where requests are actually sent. |
| **#117 `33e43b1`** (two-citizen rehearsal) | **CHANGES REQUIRED (narrow).** The rehearsal does exercise the real manager, registry and persistence, and its isolation claims reproduce. Its receipts carry no `sourceSha`, no machine-readable simulated marker, and name real endpoints and key prefixes. It adds no crash/abort-with-request-in-flight phase. |

## Inherited #98 defects are NOT fixed (my earlier tests rerun byte-for-byte on #117)
| Suite | Result on #117 | Same as on #98? |
|---|---|---|
| PR #89 regressions (36) | **36 / 36 pass** | yes |
| PR #107 `verify-pr98` + `superseded` | 6 red (D1 credentials ×3, D2 model identity ×3), 11 green | **identical** |
| PR #108 budget/lifecycle | 3 red (B1 reasoning>output, B2 cached>input, B3 lost citizen record), 16 green | **identical** |
| PR #110 independence | 11 / 14 (3 reporting gaps) | **identical** |
| Gemini's own: routing, preflight, rehearsal, experiments | 233 / 233 | n/a |

A new preflight passing does not fix these: the registry that actually sends still accepts a ChatGPT JWT (I1 below).

## Preflight audit (`test/preflight.test.ts`, 32 tests, 26 pass / 6 red by design)
| Requirement | Result |
|---|---|
| Zero network | **PASS** (N0 control, N1, N2): default and `--fake-live` CLI runs make no network/DNS attempt. |
| Default unapproved fails closed | **PASS**: exit 1, `NOT_APPROVED`, `ready:false`. |
| Fake-live does not enable a genuine paid run | **Does not enable a run; N3 [RED]:** it exits 0 and prints `READY FOR TRIAL` with `ready:true`, and nothing in the JSON marks the fixtures as fake. An exit-code consumer cannot tell it from a real authorization. |
| Bad credentials rejected, not masked | **PASS** for GPT JWT/session/Claude key/whitespace/empty/bare prefix and Claude OAuth/admin/OpenAI keys, shared variable. **C3 [RED]:** a key mistyped into the credential *name* field is printed back in the problem text. |
| Approval expiry matches the gate | **PASS**: at exactly `expiresAt` expired and not ready; 1 ms earlier ready; unparseable expiry, zero/fractional ceiling, run mismatch, absent env variable all refused. |
| Budget limits match the implementation | **B2 [RED]:** `Infinity`, the string `"5"` and `1e12` are accepted as a spend ceiling (test is `> 0`). **B3 [RED]:** a run request ceiling (1000) above the owner's approved ceiling (5) is READY. **M5 [RED]:** negative timeout, 99 retries and a zero token limit are READY (the strict assignment schema exists but preflight does not use it). |
| Wrong models / malformed input | **PASS**: unknown, cross-family, empty models, `gpt-6-luna` without effort, one citizen, two GPT, duplicates, empty roster, null/partial/unknown-family entries never yield `ready:true`; a corrupt `--config` exits 2 and prints no secret. |
| No secrets in output | **PASS** for env-supplied values (N2, N4, C1, C2, M6) except C3. |
| Preflight vs enforcement | **I1 [RED]:** preflight rejects the JWT, the registry still sends it (inherited D1). The preflight is advisory. |

## Rehearsal audit (`test/rehearsal.test.ts`, 10 tests, 6 pass / 4 red by design)
| Requirement | Result |
|---|---|
| Real manager/registry/persistence | **PASS** (H2 source facts; H3 independently reproduces the isolation receipt: a GPT-only memory reaches the GPT request and not the Claude request). The CLI runs 9 PASS phases with zero network (H1). |
| Two citizens isolated | **PASS** (H3; also PR #110 11/14 isolation tests). |
| Receipts distinguish simulated from actual | **S2, S3 [RED]:** the only marker is a prose `disclaimer`; there is no machine-readable field, and phase 3 reports `https://api.openai.com/v1/responses` and `sk-proj` / `sk-ant-api0` prefixes as if observed. S4/S5 controls pass: no Paper/port/session/physical field appears, and the disclaimer does say offline and not real Paper. |
| `sourceSha` identifies the tested source | **S1 [RED]:** rehearsal receipts have no `sourceSha`. **S6 [RED]:** the readiness report's `sourceSha` is still the hard-coded `72a5a66…` (inherited). |
| Crashes / aborted requests preserve accounting | **K1:** the rehearsal has no such phase (phase 7 only counts calls). Truthfulness there is shown only by the separate PR #108 crash/backoff tests, which pass for crash-with-request-in-flight, stale replies and revocation during backoff. |
| Receipts cannot be promoted to real evidence | **PASS in content** (no Minecraft field), **weak in form** (S2): nothing machine-checkable stops a consumer reading `status:"PASS"`. |

## Required follow-ups (Gemini)
1. Fix the inherited #98 items (D1 wire `isOpenAiApiKeyFormat` into the registry; D2 exact-or-dated-snapshot model identity; B1–B3).
2. Preflight: validate numeric limits and budgets as finite positive numbers; compare run ceiling with the approval ceiling; never print `credential.env` unless it matches `^[A-Z][A-Z0-9_]*$`; mark `--fake-live` output (`syntheticFixtures: true`, `ready:false` or non-zero exit).
3. Rehearsal: add `sourceSha` (from `git rev-parse HEAD` at run time), a top-level `environment: "offline-simulated"`, a per-phase `transport: "simulated"`, and a crash/abort-with-request-in-flight phase that checks the hold after restart.

Run: `pnpm vitest run --config qa/gate-a-provider-117/vitest.config.ts`.
