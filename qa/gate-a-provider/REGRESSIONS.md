# Live-readiness regression tests: handoff to Gemini

QA-only. **No production code, credentials, network calls or Paper.** Built on the independent review in PR #87 (`6874b760c302817b6ef4f8fb9e79e26ecaa0924b`) of PR #80 (`77b8b8ad7b65b8a6013b1a1e4297924e6ff4ac47`).

`test/live-readiness-regressions.test.ts` holds **36 ordinary assertions**. Against the vulnerable source **25 are red and 11 are green controls**. Nothing is `it.fails`, skipped, or weakened. They are meant to stay red until the defects are fixed, then go green. Do not edit an assertion to make it pass; if a requirement is wrong, say so in the PR and I will change it.

```sh
pnpm vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/live-readiness-regressions.test.ts
```

Baseline on `77b8b8a` (whole QA suite): **110 tests, 25 failed, 85 passed**, all 25 failures in this one file (`evidence/07-vulnerable-baseline-*.txt`).

## What each group requires (implementation-agnostic)

| Group | Requirement | How it is checked |
| --- | --- | --- |
| **RR-1** | A GPT request needs the same owner approval as a Claude request. | With `CIV_APPROVE_PAID_RUN` naming another run, or empty, **neither** transport receives a call; the harness's `gate` counts **every** attempt from **either** family (`requestsTaken`, `denied`). |
| **RR-2** | GPT dispatch stops at `gate.revoke()`, including a retry already in progress. | Revoke before the first request, revoke after a successful round, revoke from inside a 503 response with `maxRetries: 3` (total calls must stay 1) for **each** family. `registry.closeAll()` must keep halting both. |
| **RR-3** | A new run id must not silently reset approved spending limits. | Restart under a new run id with the same session store must **either refuse to start (error mentioning the run/session/budget) or carry spend, requests and holds forward**. Outcome tests: the request ceiling and a calibrated spend allowance still bind across the restart. Same-run-id restart must still carry (control). |
| **RR-4** | A stored decision event must not credit a paid provider for a heuristic decision. | With a heuristic fallback and zero requests sent, `LLMDecisionMade.provider` must not be `openai-responses` / `anthropic-messages` and must **agree with the registry's own `DecisionEvidence.decidedBy`** for the same citizen. A genuinely paid decision, and a `LLMSkipped` for a real paid failure, keep the paid name. |
| **RR-5** | `gpt-6-luna` works on the wire, is priced as itself, and no other model's price is silently reused. | See below. |

### RR-5 detail (facts from OpenAI's model and reasoning-guide pages, fetched 2026-11-09)

`gpt-6-luna`: id has no dated snapshot; **$0.10 in / $0.50 out per 1M**, cached input $0.01, prompts over **272K** input tokens priced 2x input / 1.5x output; reasoning model (`reasoning.effort` none|low|medium default|high|xhigh|max); reasoning tokens are **billed as output and count inside `max_output_tokens`**; `usage.output_tokens_details.reasoning_tokens` is a **subset** of `output_tokens`; a cap hit during reasoning returns `status:"incomplete"`, `incomplete_details.reason:"max_output_tokens"`, possibly with no visible text; output contains a `reasoning` item (`id`, `type`, `summary[]`) before the `message` item.

Required: the registry accepts a `gpt-6-luna` citizen **with a reasoning effort** (today it rejects both the model and any GPT effort); a price of $0.10/$0.50 (not gpt-4o-mini's $0.15/$0.60); the request carries `model:"gpt-6-luna"`, an **explicit** `reasoning.effort`, strict `json_schema`, `store:false`, a bounded `max_output_tokens`, and no `temperature`; a wire-accurate reply decodes and is priced at luna's rate with reasoning tokens counted once (inside `output_tokens`); an incomplete-during-reasoning reply is billed, makes no decision, keeps the run open and is **not retried**; replies at `service_tier` `flex`/`priority`/`scale` fail closed with a hold; a prompt over 272K is **refused at assignment or priced at the tier** (never at the base rate); cached input is never priced **below** its documented rate.

**Deprecated-model pricing is not silently reused:** if the API reports a *different model* served the call (a `gpt-6-luna` assignment answered by `gpt-4o-mini-2024-07-18`, **or a `gpt-4o-mini` assignment answered by `gpt-6-luna`, which is what an alias retarget after the 2027-01-14 shutdown would look like**), the budget fails closed with a hold and the call is not priced at the assigned model's rate. A dated snapshot of the *same* alias (`gpt-4o-mini-2024-07-18`) must still be accepted. Claude already does this and is the control.

Two requirements are **my QA judgement, not documented API rules**, and Gemini may contest them with a reason: (a) the *explicit* `reasoning.effort` (the documented default `medium` can spend the whole output cap before any visible text), and (b) *not retrying* an incomplete reply (a deterministic cap hit would just be billed again).

## Test table (state measured on 77b8b8a)

| Group | State on 77b8b8a | Test |
| --- | --- | --- |
| RR-1 | **RED** (must go green) | when the approval names a different run, NEITHER citizen sends a paid request |
| RR-1 | **RED** (must go green) | when the approval variable is absent, neither citizen sends (default deny) |
| RR-1 | **RED** (must go green) | the owner-approval gate counts EVERY paid attempt from EITHER family (1 GPT + 1 Claude request => 2 taken) |
| RR-1 | **RED** (must go green) | each refused attempt is recorded by the gate, not silently skipped (denied counter advances for GPT too) |
| RR-1 | green control (must stay green) | control: with a valid approval both citizens send |
| RR-2 | **RED** (must go green) | revoked before the first request: no paid request leaves the process |
| RR-2 | **RED** (must go green) | revoked after a successful round: the NEXT round sends nothing from either citizen |
| RR-2 | **RED** (must go green) | gpt: a retry already in progress is NOT sent once the gate is revoked |
| RR-2 | green control (must stay green) | claude: a retry already in progress is NOT sent once the gate is revoked |
| RR-2 | **RED** (must go green) | after revoke the stop is visible to the operator: denials are counted for GPT as well as Claude |
| RR-2 | green control (must stay green) | control: manager.stop() halts both citizens (the real stop path) |
| RR-3 | **RED** (must go green) | restart under a NEW run id either is refused or carries the prior spend, requests and holds forward |
| RR-3 | **RED** (must go green) | the run's request ceiling still binds after a restart under a new run id: total paid requests across both runs never exceed it |
| RR-3 | **RED** (must go green) | a spend allowance consumed under run A is not available again under run B |
| RR-3 | green control (must stay green) | control: restart under the SAME run id carries spend, requests and holds |
| RR-4 | green control (must stay green) | zero requests were sent, yet the heuristic did decide (precondition, passes) |
| RR-4 | **RED** (must go green) | the stored LLMDecisionMade provider is not a paid provider |
| RR-4 | **RED** (must go green) | the stored provider AGREES with the registry's own evidence for the same citizen |
| RR-4 | green control (must stay green) | control: a genuinely paid decision is stored under its paid provider |
| RR-4 | green control (must stay green) | control: a LLMSkipped event for a paid attempt that really failed (5xx) still names the paid provider, because that provider was tried |
| RR-5 | **RED** (must go green) | the registry accepts a gpt-6-luna citizen (with a reasoning effort) and has a price for it |
| RR-5 | **RED** (must go green) | gpt-6-luna has its OWN documented price ($0.10 in / $0.50 out per 1M), not gpt-4o-mini's ($0.15 / $0.60) |
| RR-5 | green control (must stay green) | control: a model with no configured price is refused at assignment (cost cannot be bounded) |
| RR-5 | **RED** (must go green) | the request body is valid for a reasoning model: model, explicit reasoning.effort, strict json_schema, store:false, bounded output, no temperature |
| RR-5 | **RED** (must go green) | a wire-accurate reply (reasoning item BEFORE the message, reasoning tokens inside output_tokens) decodes and is priced at luna's rate |
| RR-5 | **RED** (must go green) | a reply cut off DURING reasoning (status incomplete, no message item) is billed, makes no decision, keeps the run open, and is not retried |
| RR-5 | green control (must stay green) | the same incomplete reply on the currently allowlisted gpt-4o-mini is also billed, not retried, and makes no decision (control) |
| RR-5 | **RED** (must go green) | a reply served at service_tier 'flex' (price not modelled) fails closed with a hold |
| RR-5 | **RED** (must go green) | a reply served at service_tier 'priority' (price not modelled) fails closed with a hold |
| RR-5 | **RED** (must go green) | a reply served at service_tier 'scale' (price not modelled) fails closed with a hold |
| RR-5 | **RED** (must go green) | a prompt over luna's 272K-token tier is refused at assignment OR priced at the tier (2x input, 1.5x output); never at the base rate |
| RR-5 | **RED** (must go green) | cached input is never priced BELOW its documented rate (spend is an upper bound of the true cost) |
| RR-5 | **RED** (must go green) | gpt-6-luna assigned but a different model (gpt-4o-mini) reports having served the call: fail closed, do NOT price it at luna's rate |
| RR-5 | **RED** (must go green) | gpt-4o-mini assigned but a successor reports having served the call (alias retargeted after shutdown): fail closed, do NOT reuse the deprecated model's price |
| RR-5 | green control (must stay green) | control: a dated snapshot of the SAME assigned alias (gpt-4o-mini-2024-07-18) is accepted and priced normally |
| RR-5 | green control (must stay green) | control: Claude already refuses a reply from a different model (the behaviour the OpenAI path should match) |

## Satisfiability (the red tests are not buggy)

I applied a throwaway reference change **only in my scratch checkout** (never committed or published; it is not a fix proposal and your design may differ): allowlist and price `gpt-6-luna`; pass `reasoning.effort` through for it; give the OpenAI path a `take()`-style send gate shared with the Claude gate and handed in by the harness; refuse a restart under a different run id; check the served model against the assigned alias; let the session report who decided and have the manager stamp that. Result: **all 36 pass** (the 25 red go green, the 11 controls stay green), **Gemini's own 21 scenarios still pass (21/21)**, and the scratch tree was restored with 0 modified tracked files (`evidence/08-satisfiability-reference-patch.txt`).

## Retire these 5 tests from PR #87 when the matching RR tests go green

They describe the **vulnerable** behaviour, so they flip when it is fixed. They are intentionally left untouched here so nothing is masked. Under the reference change exactly these 5 changed state:

| PR #87 test (file) | Superseded by |
| --- | --- |
| `[GAP-MED] after gate.revoke(), NO paid request may leave the process` (`it.fails`, routing-auth-network) | RR-2 |
| `[CHARACTERISATION] gate.revoke() ... stops Claude but NOT the GPT citizen` (routing-auth-network) | RR-2 |
| `[CHARACTERISATION - operational risk] restarting under a DIFFERENT run id silently resets ...` (lifecycle-and-restart) | RR-3 |
| `[DEFECT FALLBACK-ATTRIBUTION-1] ...` (`it.fails`, accounting-retry-fallback) | RR-4 |
| `[CHARACTERISATION of FALLBACK-ATTRIBUTION-1] ... labelled with the paid providers` (accounting-retry-fallback) | RR-4 |

`[GAP-LOW]` (OpenAI credential-format check, F3) is not one of the four and stays an expected failure.

## Harness contract the tests rely on (change `test/support.ts` if you rename it, not the assertions)

`GateAOfflineHarness` options `envOverrides` (merged into the **gate's** env), `assignments`, `runId`, `sessionStore`, `maxRequestsPerRun`, `spendAllowanceUsd`; members `gate` (a `PaidRequestGate` with `snapshot.requestsTaken/denied/revokedFor`), `registry.accounting()/evidenceLog()/providerFor()/closeAll()`, `decisions()`, `store.listAllEventsForObserver()`, `openaiTransport`/`claudeTransport.calls`, and `CitizenAssignment.effort` accepted for a reasoning GPT model.

## Running it independently against Gemini's completed SHA

```sh
git fetch <remote> <gemini-branch>
qa/gate-a-provider/scripts/run-against-sha.sh "$PWD" <full-40-char-sha> /tmp/gate-a-verify
```

It creates a new detached worktree at that SHA, overlays this QA (untracked, never edited), and runs: the regressions, the whole independent suite, and the candidate's own offline suite. Exit code is non-zero if any fail. **Acceptance for "defects 1-4 and the gpt-6-luna compatibility are fixed": all 36 pass and nothing else regresses.** That would show offline correctness only; the live properties remain NOT PROVEN until a real, capped, staged run (see the recommendation in `README.md`).
