# Independent QA of PR #80: GPT / Claude provider readiness (Gate A)

Reviewer: Claude Sonnet 5.5. I did not author PR #80. **PR #80 and all production code are unmodified** (my mutation experiments ran in a scratch checkout and were reverted; the tree was verified clean afterwards). No credentials, no paid inference, no live network, no Paper.

| | |
| --- | --- |
| Follow-up | `REGRESSIONS.md`: 36 ordinary regression assertions (25 red on the vulnerable source) for the four critical defects and `gpt-6-luna`, with a handoff for Gemini |
| Candidate | PR #80, head `77b8b8ad7b65b8a6013b1a1e4297924e6ff4ac47` (`experiments/gate-a-provider-readiness`, base `72a5a66`) |
| QA branch | `qa/gate-a-provider-independent-review` |
| What ran, unmodified | the real `AgentManager`, `CitizenProviderRegistry`, `OpenAiResponsesProvider`, `ClaudeMessagesProvider`, `createClaudeSdkTransport` driving the real `@anthropic-ai/sdk@1.3.0`, real SQLite store |
| What is simulated | only the HTTP wire. **No real provider response has ever been received.** |

## Decision

**Offline software behaviour: PASS.** Gemini's 21 scenarios reproduce exactly, and 74 independent tests found the routing, privacy, accounting, restart and stale-reply machinery to be sound, with the defects listed below.

**"READY FOR AUTHORIZED 1v1 LIVE TRIAL": NOT SUPPORTED. Verdict: CHANGES REQUIRED before any live request.** Three items must be fixed or consciously accepted first (B1-B3), and the documentation contains errors an operator would act on (B4). Nothing in this review is evidence about real provider behaviour, so every live property remains **NOT PROVEN**.

| Area | Verdict |
| --- | --- |
| Gemini's 21 offline scenarios reproduce | **PASS** (21/21, runner 21 PASS + 3 NOT PROVEN, typecheck clean; regenerated JSON report differs only in timestamps/latencies) |
| Per-citizen routing and privacy | **PASS** |
| Independent memory and restart state | **PASS** (one operational caveat, F4) |
| Stale replies after death / disconnect / kick | **PASS** (Gemini tested death only) |
| Concurrent GPT / Claude decisions | **PASS** |
| Request / token / budget accounting | **PASS** |
| Billable attempts with unknown usage | **PASS** (Gemini tested one case; I tested both families, 5 modes each) |
| Retry and timeout boundaries | **PASS** |
| Attribution of heuristic fallbacks | **FAIL in persisted events** (F1); correct in the registry's own evidence |
| Emergency stop / approval gate | **FAIL for the GPT citizen** (F2) |
| Authentication guidance | **CHANGES REQUIRED** (omits the real Sign in with ChatGPT; wrong citation; see below) |
| Model IDs, prices, usage qualification | **CHANGES REQUIRED** (every allowlisted OpenAI model is deprecated, F5) |
| Live API behaviour, real billing, real Paper | **NOT PROVEN** |

## What I ran

```sh
pnpm vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts   # Gemini's 21
pnpm tsx experiments/gate-a-provider-readiness/src/runner.ts                       # Gemini's runner
pnpm vitest run --config qa/gate-a-provider/vitest.config.ts                       # my 74, 3 consecutive runs
```

The repo's real socket / DNS guard (`test-support/setup.ts`) is active for every test, and one control test proves it is live (a raw `net.connect` to `api.openai.com:443` is refused and recorded), so "zero real traffic" is not vacuous.

**Independence.** Gemini's simulator emits an SDK-only convenience field (`output_text`) that the real Responses wire JSON does not carry, and it was written by the same author as the adapters' assumptions. My payloads are wire-accurate (OpenAI `output[].content[]`; Claude with an adaptive-thinking block before the text), written from the providers' documented shapes. The adapters decode them. This is a sensitivity check, not a substitute for a live response.

**Mutation control (the passing tests can fail).** I broke production behaviour one change at a time in a scratch checkout; each mutant turned only the intended tests red (`evidence/05-*`), then the files were restored:

| Mutant | Result |
| --- | --- |
| M1 stale-epoch check disabled | 1 failed (the death/stale test) |
| M2 disconnect handled as cancel instead of suspend | 2 failed (disconnect, kick) |
| M3 Claude billable-unknown attempt not held | 3 failed |
| M4 reported tokens not charged to the citizen | 5 failed |
| M5 restart forgets in-flight reservations | 1 failed (crash recovery) |

## Findings

| ID | Severity | Finding | Test |
| --- | --- | --- | --- |
| **F1** | Medium | **Heuristic fallbacks are mislabelled in the persisted record.** `manager.ts` stamps `LLMDecisionMade` / `LLMSkipped` with `provider: cognition.name`; the session's name is always the *primary* provider and a `HighLevelDecision` carries no provenance. With a heuristic fallback and zero requests sent, the store says `gpt-a: openai-responses`, `claude-a: anthropic-messages`, while the registry's own evidence correctly says `heuristic`. The two records contradict each other. | `it.fails` desired behaviour + characterisation |
| **F2** | Medium | **The owner-approval gate and `revoke()` apply to Claude only.** `PaidRequestGate` is consulted by the Claude SDK transport; the OpenAI path has no gate. A GPT citizen sends with `CIV_APPROVE_PAID_RUN` unset and no approval record, and `gate.revoke("operator emergency stop")`, which the operator checklist (§4.3) names as the emergency stop, stops Claude but **GPT keeps spending**. The real stop (`manager.stop` → `registry.closeAll`) does stop both. The approval expiry and ceiling also never apply to GPT. | `it.fails` + 2 characterisations |
| **F3** | Low | The OpenAI path has no credential-format check. The Claude path rejects `sk-ant-oat…` / `sk-ant-admin…` / arbitrary tokens before any network use; a ChatGPT-style JWT is accepted and sent as `Bearer` to `api.openai.com`. The docs' "never passed to the network" is true only for Claude. | `it.fails` + characterisation |
| **F4** | Medium (operational) | **A new run id silently resets spend, request count and holds to zero.** Restored accounting is keyed on `prior.runId === runId`. The checklist tells the operator to create the run id with `$(date +%Y%m%d%H%M%S)`, so every restart from a new shell is a fresh $1.00 / 80-request budget. Within one run id the budget is carried across restarts, crashes (in-flight reservations become holds), and closures. | characterisation |
| **F5** | **High for planning** | **Every OpenAI model in the repo's allowlist is deprecated** (`gpt-4o-mini`, `gpt-4o`, `gpt-4.1-mini`, `gpt-4.1`), with dated snapshots scheduled to shut down **2027-01-14** per OpenAI's deprecations page. The plan recommends `gpt-4o-mini` as the "low-cost" model and says nothing about it. See `SOURCES.md` #1-2. | n/a (external fact) |
| **F6** | Low | Documentation errors an operator would act on: "Paper 1.21.6 build #48" vs the repo target `1.21.11`; port `25565` offered as the test port, which is the repo's live default; the 20 s cooldown behind the cost projection is never set (default 60 s); the quoted Anthropic wording is not on the cited page; unverifiable ToS section numbers; and the report's headline verdict overclaims for something that has never seen a real response. | `SOURCES.md` |
| F7 | Low (latent) | Haiku 5.5 is priced 5x above a 100,000-token prompt; the repo's table is right for its default 16K limit but nothing stops a larger `maxInputTokens`, which would under-estimate cost ~5x. | `[LATENT]` test |
| F8 | Info (design) | One provider's cost anomaly (unknown usage, wrong model, non-standard tier) closes the **shared** budget and stops the *other* citizen too. Intended as a kill-switch, but a single unreadable reply ends a 1v1 trial. | tested, both families |

Strengths worth stating, each tested: stale replies are discarded **and still billed**; a suspended (disconnected/kicked) citizen sends nothing and resumes on `CitizenSpawned`; a request that ignores cancellation cannot overlap a new one; cancellation of a sent request leaves a billable-unknown **hold**, not a refund; billed-but-unusable replies (garbage text, refusal, `max_tokens`) still charge their reported usage because the reservation settles *before* the output is interpreted; retries share one deadline and one request budget; error bodies echoing the key or a private memory never reach events; hostile `ANTHROPIC_*` / `OPENAI_*` environment variables do not redirect traffic or leak; no cross-family fallback exists.

## Authentication: what this harness can and cannot assume

Three different things are conflated in PR #80; the primary sources (`SOURCES.md`) separate them:

1. **Ordinary API usage (the only path this harness implements).** An API key from the OpenAI Platform or Anthropic Console, billed per token to that account. The harness reads keys from environment variables (`KEY_GPT_A`, `KEY_CLAUDE_A`). Both providers recommend API keys for programmatic and automated use.
2. **OpenAI "Sign in with ChatGPT" (supported, but gated; not implemented here).** OpenAI documents an official integration that lets an *eligible* user (Plus/Pro) spend their **ChatGPT plan** inside a *participating* app. It is "currently available to selected commercial partners through a limited trial"; plan usage is "available to all open-source partners and selected private clients"; it needs separate Responses API scopes the user authorizes; and it "doesn't grant access to the user's API key". It is a user-facing OAuth flow with an approved client, not a credential you paste into a server. This repository has no OAuth client, no scope handling and no approval, so **this custom harness cannot assume it**. PR #80's blanket "INELIGIBLE & PROHIBITED" is wrong in kind (a supported route exists) though right in effect for this repo today.
3. **Everything else with a subscription credential.** Copying a Codex `auth.json`, a ChatGPT browser session token, or a Claude Code / Claude.ai OAuth token into a backend is not a supported route. For Claude this is explicit in Anthropic's own page: subscription OAuth is for Anthropic's native apps; "developers building products or services … should use API key authentication"; Anthropic "does not permit third-party developers to … route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." The repo enforces that by key prefix. OpenAI does not (F3).

**For this harness: use dedicated, prepaid, spend-capped API keys for both providers.** A subscription is a different product with different billing and no API credits.

## Qualification of model IDs, prices and usage

- `claude-haiku-5-5`: **ID correct**; **price correct up to 100K prompt tokens** ($0.10 / $0.50 per 1M); dateless IDs are pinned snapshots, so the adapter's `response.model === request.model` fail-closed check should hold.
- `gpt-4o-mini`: **price correct** ($0.15 / $0.60) **but the model is deprecated** (F5). The repo itself says its Claude prices "were not checked against an invoice", and its OpenAI table is only a "documented local price table".
- Every cost figure anywhere in the repo or PR is an **estimate from a local table and from simulated `usage` numbers**. The registry's "confirmed charge" means "matches the table for the tokens the *simulated* response claimed", not a bill. Reconcile against the provider dashboards after any live run.
- Adaptive thinking on Haiku 5.5 bills thinking tokens as output; with `effort: "low"` and `maxOutputTokens: 1024` a reply can stop at `max_tokens` after being billed (handled: charged, no decision). How often that happens is unknown without a live response.

## Blockers before any live request

| | Blocker | Why |
| --- | --- | --- |
| **B1** | Decide F2: extend the approval gate / `revoke()` to the GPT path, **or** change the checklist so it states that `revoke()` only stops Claude and that the stop procedure is `manager.stop()` | An operator following the written emergency stop leaves one paid citizen running |
| **B2** | Choose a **non-deprecated** OpenAI model and add it to the allowlist deliberately (with its price), or consciously accept a ~9-week window on `gpt-4o-mini` | F5 |
| **B3** | Fix F1 (minimal: let the session report who decided, e.g. a `decidedBy` on the returned decision or a `lastDecidedBy()`, and have the manager stamp that) before using any "decisions are correctly attributed" claim as Gate A evidence | Evidence integrity |
| **B4** | Correct the documentation: add the real Sign in with ChatGPT distinction; fix the Anthropic citation and unverifiable section numbers; version (1.21.11); port (not 25565); set `LLM_COOLDOWN_MS` explicitly; use a **stable** run id (F4) | Operators act on these |

Not blockers but should be tracked: F3, F4 (if B4's stable-run-id fix is adopted), F7, F8.

## Recommendation for future low-cost 1v1 provider testing

Stage it so each step proves something the previous one cannot, and stops at the first surprise. All numbers are upper bounds computed with the verified list prices.

1. **Stage 0, no spend.** Land B1-B4. Re-run this suite and Gemini's on the final SHA.
2. **Stage 1, provider smoke (no Minecraft).** One GPT request and one Claude request through the real adapters with a ~200-token prompt and a hard cap of **$0.05 and 4 requests** per provider, on dedicated keys with dashboard spend limits. This is the first time anything is learned about: `Authorization: Bearer` acceptance on Anthropic, strict JSON schema / `output_config.format` / `effort` acceptance, the model echo, real `usage` fields (including thinking tokens), and real latency. Expected cost under $0.001. Success = both decode, usage present, model echoed, ledger within the dashboard to the cent.
3. **Stage 2, 1v1 on a mock body, one citizen at a time.** Same keys, **$0.25 / 20 requests**, then both citizens concurrently. Verify per-citizen accounting against two dashboards, a deliberate mid-run kill and restart **with the same run id**, and that the emergency stop halts both.
4. **Stage 3, 1v1 on an isolated Paper world,** only after the separate Paper readiness work. Plan: ~10 minutes, 60 decisions at the configured cadence (about $0.02 at the verified prices and the document's token assumptions), cap **$1.00 / 80 requests**.

Abort conditions at every stage: any `unknown usage` closure, any model mismatch, any dashboard/ledger disagreement above rounding, any request after the stop command.

## Reproduce

```sh
pnpm install --frozen-lockfile
pnpm vitest run --config qa/gate-a-provider/vitest.config.ts          # 74 tests, offline
pnpm exec eslint qa/gate-a-provider
```

Files: `test/lifecycle-and-restart.test.ts` (14), `test/accounting-retry-fallback.test.ts` (45), `test/routing-auth-network.test.ts` (15), `test/support.ts`, `SOURCES.md`, `evidence/`.

`it.fails` marks a confirmed defect or gap: it states the *desired* behaviour, stays green while the defect exists, and turns red when it is fixed (then convert it to a plain `it`). Three exist: F1, F2, F3. Tests named `[CHARACTERISATION]` pin current behaviour I am reporting, not endorsing.

## Limits of this review

- Everything is offline. Nothing here demonstrates what OpenAI or Anthropic actually returns, bills, rate-limits or rejects.
- Pricing and deprecation facts are as fetched on 2026-11-09 and may change.
- I did not review the Paper / Mineflayer side or the rest of the repository's CI.
- The 21 scenarios and my 74 tests exercise the code through a mock body and a harness that sets `allowPaidRequests: true` and hands out synthetic keys; they do not test environment-based key loading.
