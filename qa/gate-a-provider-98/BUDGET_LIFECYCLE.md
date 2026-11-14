# Mission 2: provider budget and lifecycle adversarial QA (against PR #98, `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99`)

QA only, OFFLINE (simulated transports, synthetic keys, repo network guard on). Does not repeat the 36 regressions or the #87 lifecycle tests. Ordinary assertions only; no `it.fails`, no skip. Result against #98: **19 tests, 16 pass, 3 fail** (`evidence/m2-budget-lifecycle-against-2b7f1e1.txt`). Run: `pnpm vitest run --config qa/gate-a-provider-98/vitest.config.ts qa/gate-a-provider-98/test/budget-lifecycle.test.ts`.

**Overall: the budget design is sound where it matters most (no silent reset of approval or spend through a changed run id, a crash, a failing store or a bad usage block). Three weaknesses found, none of which sends an unapproved request.**

| Area | Test | Result |
|---|---|---|
| 1 Concurrency | request ceiling, both citizens ticking at the same instant, ceiling 1 | pass (exactly 1 sent) |
| 1 Concurrency | spend allowance fitting one in-flight reservation, GPT and Claude hang simultaneously | pass (only 1 leaves; reserved never exceeds allowance) |
| 2 Crash / restart | GPT and Claude: request on the wire, process "crashes" (no cancel/stop), restart under a different run id with allowance = 1.5 reservations | pass (the in-flight request stays an unverified hold; no second request) |
| 3 Revocation during backoff | GPT and Claude: 503, revoke inside the 600 ms retry wait | pass (retry never sent, no decision) |
| 4 Unknown usage | missing usage block (GPT); missing output_tokens, string counts (Claude) | pass (closed, hold, no decision) |
| 4 Unknown usage | **B1** GPT `reasoning_tokens` (5000) > `output_tokens` (50) | **FAIL**: accepted, run stays open |
| 4 Unknown usage | **B2** GPT `cached_tokens` (9000) > `input_tokens` (100) | **FAIL**: accepted, run stays open |
| 5 Stale responses | reply arriving after death / after disconnect | pass (no decision; the billed call is still charged) |
| 6 Persistence | truncated session file | pass (startup refused) |
| 6 Persistence | leftover `.tmp` from an interrupted atomic write | pass (ignored) |
| 6 Persistence | envelope deleted, closure present on citizen records | pass (closure survives) |
| 6 Persistence | `save()` starts throwing | pass (no further paid requests) |
| 6 Persistence | hand-edited negative stored spend | pass (refused) |
| 6 Persistence | **B3** one citizen's record removed while the envelope still shows 2 requests | **FAIL**: startup succeeds, that citizen restarts at zero, experiment `requestsUsed` drops below the envelope's |

## Findings for Gemini

- **B1/B2 (hardening, low-medium).** `readUsage` takes `input_tokens` and `output_tokens` and ignores the detail fields. Impossible subset relations (`reasoning_tokens > output_tokens`, `cached_tokens > input_tokens`) mean the provider's billing data is internally inconsistent; the right response is the same as for missing usage: close with a hold. Today spend is computed from `output_tokens` alone, so if the true figure is `reasoning_tokens` the run under-counts without noticing.
- **B3 (low-medium).** The envelope is written with totals, but startup only restores its `closedReason`. Citizen records are the only source of per-citizen spend, so a lost record (manual edit, partial copy of the file) silently resets that citizen. Cross-check at startup: if an envelope exists, every assigned citizen must have a record, and envelope `requestsUsed`/`spendUsd` must be ≥ the sum of the accounts; otherwise refuse to start.
- **R4 (Hold Reconciliation, Round 6).** At startup, `CitizenProviderRegistry` reconciles total unverified held budget: `sumHeld < storedEnvelope.heldUsd - 1e-6` refuses startup. Unverified holds cannot be shed by editing individual citizen session records.
- **R5 (Irrecoverable Dual Deletion Limit, Round 6).** If BOTH the `__envelope__` header and an individual citizen record are deleted from the persistent session file, no authoritative historical anchor remains. The registry starts cleanly with the surviving citizen, and the deleted citizen re-initializes at zero spend. Application-level validation cannot recover destroyed storage; persistent session stores must be guarded by OS permissions, atomic file operations, and independent audit logs.

## Not covered / needs a real provider

Real provider billing (actual `usage` fields under adaptive thinking, whether `reasoning_tokens` is really a subset), real retry headers, real latency and rate limits, and any behaviour of a real crash (process kill between write and rename) beyond what the atomic `.tmp` + rename pattern implies.
