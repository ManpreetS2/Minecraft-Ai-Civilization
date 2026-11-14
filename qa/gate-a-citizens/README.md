# Mission 4: citizen independence and memory QA (V1: distinct GPT and Claude citizens)

Source: the provider candidate I independently reviewed, PR #98 at `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99` (verdict CHANGES REQUIRED, narrow; see PR #107). A newer Gemini branch (#106, `fix/gate-a-provider-hardening`) exists and is **not** tested here. QA only; OFFLINE (simulated transports, synthetic keys, repo network guard on, real SQLite file for the restart tests); no credentials, paid calls, Paper, production edits or new AI behaviour.

Result against #98: **14 tests, 11 pass, 3 fail** (`evidence/independence-against-2b7f1e1.txt`). The 3 failures are provenance gaps in reporting, not independence failures. Registry-level identity, statelessness, planted-secret, per-citizen limit and restart tests already exist (`packages/cognition/src/routing/citizen-routing.test.ts`, #87) and are not repeated; these tests go through the integrated path AgentManager → SQLite → context pack → registry → wire request.

## Independence properties

| Property | Offline result | Evidence |
|---|---|---|
| Distinct identity | **PASS** | two sessions, two provider objects, evidence rows carry the exact citizen/family/model/provider; each request carries only its own name and key; personalities differ and persist |
| Private memory | **PASS** | a memory and a persistent fact owned by one citizen reach only that citizen's wire request, including a memory that names the other citizen as `relatedCitizenId`. A memory with no stored actor-private source event is not delivered at all (provenance rule), which is stricter than the property |
| Isolated conversation state | **PASS** | a reply produced for one citizen never appears in the other's later requests, and is not replayed to its author; no `previous_response_id`/`conversation`/`user`, `store:false`, one Claude message per call |
| Citizen-specific budgets | **PASS** | a per-citizen request limit stops only that citizen, is attributed to it, and still binds after a restart under a new run id |
| Persistent restart state | **PASS** | same-run restart restores sessions and personalities; memory stays private across run A, same-run restart and a new run id; new run renews sessions, keeps family; the persisted session file holds no memory, reply or key text |
| Heuristic is never presented as a model decision | **PASS** | with the explicit heuristic fallback and zero requests: stored provider `heuristic`, evidence `fallback`/`heuristic`, accounting all zero |
| Simulated transport is distinguishable from a real one | **FAIL [GAP]** | a decision through an injected test transport is stored as `openai-responses`/`anthropic-messages`; nothing in the stored event or evidence row marks it simulated |
| Readiness report states that its PASSes are offline | **FAIL [GAP]** | no top-level field says offline/simulated; 21 `PASS` rows sit beside 3 `NOT PROVEN` |
| Readiness report names the source it ran on | **FAIL [GAP]** | `SOURCE_SHA` is a hard-coded literal (`72a5a66…`) in `runner.ts`, so a report regenerated on #98 still names an older commit |

## What passes but only offline, and needs a real controlled provider trial

That the real GPT and Claude endpoints behave statelessly as these requests assume (the simulator cannot show a server-side conversation leak); that real model replies do not carry one citizen's text into the other's memory through the game (the test replies are fixed strings); that real latency/rate limits do not couple the two citizens; the real `usage` fields behind per-citizen accounting; and that two real citizens with the same prompt actually decide independently rather than similarly. Community-scoped bulletins and heard speech are covered by the repository's SEC-001 tests; I did not re-verify them here.

## Recommendations (small)

1. Stamp each evidence row and `LLMDecisionMade` event with the transport kind (`live` vs `injected`) and make the readiness report carry `mode: "offline-simulated"` at the top level.
2. Derive `sourceSha` from `git rev-parse HEAD` at run time.
3. Treat the three gaps as blockers only for any claim of "verified GPT/Claude independence"; they do not weaken the isolation properties above.

Run: `pnpm vitest run --config qa/gate-a-citizens/vitest.config.ts`.
