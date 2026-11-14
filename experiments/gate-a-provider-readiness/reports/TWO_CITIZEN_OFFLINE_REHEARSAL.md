# Two-Citizen Offline Integration Rehearsal Report (Mission 3)

> [!CAUTION]
> **MANDATORY DISCLAIMER — OFFLINE SIMULATION ONLY**  
> All activity in this rehearsal was executed strictly offline using simulated HTTP wire transports and deterministic synthetic observations.  
> **This rehearsal does NOT represent real Paper Minecraft execution, genuine server physics, or live LLM provider inference.**  
> Offline simulated verification is a prerequisite safety gate and does NOT constitute or claim completed Gate A acceptance.

---

## 1. Overview & Verification Charter

In accordance with the **Minecraft AI Civilization Charter** (`project.md`) and the provider integration sequence, **Mission 3** delivers an integration-level offline rehearsal exercising the production `CitizenProviderRegistry`, `AgentManager`, `CivilizationStore`, `PaidRequestGate`, and session persistence boundaries under a 1v1 citizen configuration (one GPT citizen, one Claude citizen) with mocked HTTP wire transports.

### Scope of Rehearsal
1. **Concurrency**: Both citizens generating decisions concurrently.
2. **Context & Memory Isolation**: Strict separation of prompt contexts, local observations, and private memories.
3. **Distinct Provider Routing & Auth**: GPT routing strictly to OpenAI with Bearer key; Claude routing strictly to Anthropic with x-api-key; zero cross-traffic.
4. **Persisted Decision Attribution**: Verification that `LLMDecisionMade` and `DecisionEvidence` accurately record citizen identity and model provenance.
5. **Heuristic Fallback Attribution**: Verification that local heuristic fallback decisions are attributed to `'heuristic'` and never to a paid provider.
6. **Multi-Run Budget Persistence**: Verification that restarting under a new run ID carries prior spend and request counts forward without resetting to zero.
7. **Unified Emergency Revocation**: Immediate abort and halt of concurrent in-flight and subsequent requests upon `gate.revoke()`.
8. **Fail-Closed Malformed & Unknown Usage**: Immediate closure of admissions and prevention of unmeasured spend upon encountering missing or null usage tokens.
9. **Graceful Shutdown & Data Integrity**: Draining pending operations and preserving complete SQLite event logs on disk.

---

## 2. Rehearsal Execution & Machine-Readable Receipts

The rehearsal was executed via the automated rehearsal CLI:
```bash
pnpm provider:rehearsal
```
Receipts were written to:
`experiments/gate-a-provider-readiness/reports/rehearsal-receipts.json`

### Summary Statistics
- **Overall Verdict**: **PASS** (9/9 phases passed)
- **Total Phases**: 9
- **Passed**: 9
- **Failed**: 0
- **Total Paid Calls Sent**: 12 (mocked wire requests)
- **Total Spend Simulated**: \$0.00105

---

## 3. Detailed Phase Results

| Phase | Scenario ID | Description | Status | Invariants Verified |
|:---|:---|:---|:---:|:---|
| **Phase 1** | `REHEARSAL-01` | Concurrent Decisions | **PASS** | Parallel tick dispatch, concurrent adapter calls, zero race conditions or deadlocks. |
| **Phase 2** | `REHEARSAL-02` | Prompt & Memory Isolation | **PASS** | Strict bidirectional isolation: GPT prompt contains oak log and vault secret; Claude prompt contains cobblestone and safehouse secret; zero leakage. |
| **Phase 3** | `REHEARSAL-03` | Provider Routing & Credentials | **PASS** | Distinct API endpoints (`api.openai.com/v1/responses` vs `api.anthropic.com/v1/messages`), distinct credential env variables and keys. Zero cross-routing. |
| **Phase 4** | `REHEARSAL-04` | Persistence & Provenance Attribution | **PASS** | Stored `LLMDecisionMade` events and `DecisionEvidence` entries attribute exact citizen ID (`gpt-a` vs `claude-a`) and adapter (`openai-responses` vs `anthropic-messages`). |
| **Phase 5** | `REHEARSAL-05` | Heuristic Fallback Distinction | **PASS** | When spend limits refuse admissions, local heuristic fallback answers with `decidedBy: "heuristic"`. Zero paid requests sent; never credited to paid providers. |
| **Phase 6** | `REHEARSAL-06` | Restart Budget Persistence | **PASS** | Restarting under a new run ID with persistent `CitizenSessionStore` carries forward 2 requests and \$0.00105 spend; limits are not reset to zero. |
| **Phase 7** | `REHEARSAL-07` | Emergency Revocation Drill | **PASS** | `gate.revoke()` during concurrent in-flight requests aborts processing; subsequent tick dispatches denied immediately. |
| **Phase 8** | `REHEARSAL-08` | Fail-Closed on Unknown Usage | **PASS** | Missing/null token usage closes admissions fail-closed (`closedReason: "missing token usage"`). Zero subsequent requests permitted. |
| **Phase 9** | `REHEARSAL-09` | Graceful Shutdown & Store Integrity | **PASS** | Clean harness stop drains all pending manager operations (`pendingOps === 0`) and preserves intact SQLite records on disk. |

---

## 4. Verification Evidence & Artifacts

- **Automated Vitest Suite**: `experiments/gate-a-provider-readiness/test/two-citizen-offline-rehearsal.test.ts` (9 tests passing)
- **Executable CLI**: `scripts/provider-rehearsal.ts` (`pnpm provider:rehearsal`)
- **JSON Receipts**: `experiments/gate-a-provider-readiness/reports/rehearsal-receipts.json`
- **Rehearsal Engine**: `experiments/gate-a-provider-readiness/src/rehearsal-runner.ts`
