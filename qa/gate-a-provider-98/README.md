# Mission 1: independent verification of Gemini's provider repair (PR #98)

**Verdict for exactly `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99`: CHANGES REQUIRED (narrow).** The five reported defects are fixed and all 36 regression assertions pass unchanged. Two further defects remain that the PR text claims to have closed (credential validation, model-response identity), and 7 old characterization tests now fail because the behaviour they pinned is gone.

OFFLINE only: simulated transports, synthetic keys, repo network guard on, no Paper, no credentials, no paid call, no production edit. Original assertions preserved: `qa/gate-a-provider/**` is byte-identical to PR #89's head (`8402d372`) and is not edited here.

## Unchanged-assertion runs against #98 (evidence/*-against-2b7f1e1.txt)

| Run | Result |
|---|---|
| `live-readiness-regressions.test.ts` (PR #89's 36 assertions) | **36 / 36 pass**, unchanged |
| whole `qa/gate-a-provider` (PR #87 + #89) | 103 pass, **7 fail** (all obsolete expectations, table below) |
| `experiments/gate-a-provider-readiness` | 21 / 21 pass |
| `packages/cognition` + `packages/agent-core` | 1341 pass, 2 time out under whole-package load (`cloud-admission-adversarial` randomized test, `community-container-contents`); both pass in isolation (3/3 and 1/1), so environmental, not caused by #98 |

## The 7 older tests that fail on #98: obsolete, not regressions

Each failure is the documented vulnerable behaviour no longer happening. None is a safety regression, none was skipped or hidden, and none is wrapped in `it.fails` here. Ordinary replacements are in `test/superseded-expectations.test.ts` (4 tests, all pass); the originals are left in place so the owner decides when to retire them (see SUPERSEDED.md).

| # | Old test (qa/gate-a-provider) | Why it fails now | Classification |
|---|---|---|---|
| 1 | CHARACTERISATION OpenAI path has no key-format check, JWT sent | Fails with "paid requests are not approved" (default-deny). Not because of a key check | **Obsolete expectation, but it hides a live gap: see D1** |
| 2 | CHARACTERISATION OpenAI not consulted by approval gate | GPT now refuses without approval | Obsolete (fixed, RR-1) |
| 3 | CHARACTERISATION revoke stops Claude not GPT | Now stops both | Obsolete (fixed, RR-2) |
| 4 | `it.fails` GAP-MED no request after revoke | The `it.fails` now passes ("Expect test to fail") | Obsolete (fixed, RR-2) |
| 5 | `it.fails` DEFECT FALLBACK-ATTRIBUTION-1 | Same flip | Obsolete (fixed, RR-4) |
| 6 | CHARACTERISATION stored decisions labelled paid with zero requests | Now stored as `heuristic` | Obsolete (fixed, RR-4) |
| 7 | CHARACTERISATION different run id silently resets spend | Spend now carries (0.00105 vs 0) | Obsolete (fixed, RR-3) |

Still genuinely open and still passing as expected-failure in the old suite: `[GAP-LOW]` "OpenAI path should refuse non-API-key credentials" (`it.fails`, unchanged, green). That is D1.

## Defects found in #98 (ordinary failing assertions in `test/verify-pr98.test.ts`)

**D1: GPT credential validation is not wired.** The PR says it "rejects non-Platform credentials (ChatGPT subscription JWTs, session ids, Claude keys)". `isOpenAiApiKeyFormat` is exported but has no caller (`git grep` shows only its definition and re-export); `preflight.ts` checks Claude keys only. With a valid approval, a `eyJ...` JWT, a `sess-...` token, and a `sk-ant-api03-...` key are each sent as the Bearer credential (3 red tests; a Platform-shaped key is the green control). Policy relevance: PR #80's own authentication analysis forbids using subscription credentials as a backend.

**D2: model-response identity accepts any model whose name starts with the assigned name plus `-`.** `reportedModel.startsWith(\`${model}-\`)` means assigned `gpt-4o` accepts a reply from `gpt-4o-mini-2024-07-18` or `gpt-4o-audio-preview`; `gpt-4.1` accepts `gpt-4.1-mini-...`. The decision is applied, the run stays open, no hold. Cost direction is conservative in the cases I could construct (the assigned model is the pricier one), so this is an identity/attribution failure, not an under-billing one; it still contradicts "mismatched or silently swapped models fail closed". Dated snapshot of the same model is correctly accepted (green control). Reference fix: accept only `^model(-YYYY-MM-DD)?$`.

## What was independently verified and passes

- Approval gating, both families: expired approval blocks both; the approval ceiling is one shared counter (maxRequests=1 over GPT+Claude lets exactly one request out).
- Emergency revoke: aborts a request already in flight for GPT and for Claude (returns long before the 30 s timeout, one call recorded, no decision applied).
- Cumulative accounting across three run ids with the real JSON session store: requests and spend never decrease and the shared ceiling binds across A, B, C.
- Provider attribution and reasoning-token accounting: covered by the 36 (and re-run unchanged); `gpt-6-luna` reasoning tokens counted once inside `output_tokens`.
- Credentials for Claude: refused by format (unchanged, tested in #87).

## Reference-fix check (scratch only, never published)

A two-line change (the regex above; calling `isOpenAiApiKeyFormat` in `assertAssignment` for GPT) turns all 13 tests in `verify-pr98.test.ts` green (`evidence/reference-patch-check.txt`), then was reverted.

## Run

`pnpm vitest run --config qa/gate-a-provider-98/vitest.config.ts qa/gate-a-provider-98/test/verify-pr98.test.ts` (6 red: D1 x3, D2 x3; 11 green controls) and `.../superseded-expectations.test.ts` (4 green). Budget/lifecycle challenge is a separate PR (Mission 2).
