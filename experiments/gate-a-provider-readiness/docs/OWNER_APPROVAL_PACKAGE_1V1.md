# Owner Authorization & Configuration Package: 1v1 Technical Trial (Step 2)

> [!CAUTION]
> **AUTHORIZATION REQUEST ONLY — ZERO PAID CALLS ARE PRE-AUTHORIZED**  
> This document specifies the precise operational boundaries, budget limits, emergency procedures, and cryptographic/source prerequisites for a future **Step 2 controlled technical trial**.  
> **No live network or paid inference is authorized until the Owner explicitly approves this package in writing.**

---

## 1. Prerequisites Checklist

Before owner authorization can be granted or scheduled, the following prerequisites must be verified green:

- [ ] **Charter Step 1 Complete (Solo Paper Smoke):**
  - Solo citizen (Atlas) has run alone on a dedicated, isolated Paper server (`localhost:25567`, RCON `25577`) under heuristic decision-making (`LLM_PROVIDER=none`).
  - Bot survival, wood gathering, food eating, bed navigation, curfew adherence, and clean process termination have been independently witnessed and approved.
  - Windows-native process/world lock ownership (issue #176) is resolved.
- [ ] **Provider Offline Verification Complete (Round 7):**
  - Full workspace passes `pnpm test` (217 files, 2,565+ tests).
  - Claude 1 independent QA suite (`qa/gate-a-provider-r4`) passes 100% (89/89 tests).
  - Four-citizen (2v2) deterministic rehearsal passes 100% (9/9 phases).
  - Preflight CLI fails closed (`pnpm provider:preflight` exits with code 1).
- [ ] **Exact Git Source Baseline:**
  - Base Commit: `60a88239acf065153bafe70f65a65d5867c884ea` (PR #171)
  - Integration Head: Exact signed commit of PR #171 after round 7 test harness alignment.

---

## 2. Trial Topology: 1v1 Controlled Infrastructure Scope

This technical trial is strictly limited to proving **transport telemetry, credential separation, token accounting, and emergency stop**. It does NOT attempt full civilization gameplay.

| Citizen ID | Family | Assigned Model Identifier | Secret Env Variable | Role / Community |
|:---|:---:|:---|:---|:---|
| `gpt-a` | `gpt` | `gpt-4o-mini-2024-07-18` | `KEY_GPT_A` | North Community |
| `claude-a` | `claude` | `claude-3-5-haiku-20241022` | `KEY_CLAUDE_A` | South Community |

### Strict Isolation Rules
1. `KEY_GPT_A` and `KEY_CLAUDE_A` must contain distinct, non-overlapping credentials.
2. If either key is missing, malformed, or detected on the opposite citizen, the cluster fails closed immediately.
3. Private scratchpads, inventories, and memory facts never cross community boundaries.

---

## 3. Strict Safety & Spend Ceilings

The trial enforces hard code-level ceilings that cannot be bypassed:

```json
{
  "maxCumulativeSpendUsd": 1.00,
  "maxTotalRequests": 20,
  "maxConcurrency": 2,
  "perRequestTimeoutMs": 15000,
  "maxRetries": 1
}
```

- **Spend Limit:** If total cumulative spend reaches **$1.00 USD**, the admission gate closes permanently.
- **Request Limit:** If total requests across both citizens reach **20 requests**, the admission gate closes permanently.
- **Fail-Closed on Corrupt Metadata (R1/R3):** If any response omits model identity, returns an unverified model, or provides invalid token counts, admissions close immediately with an unverified hold.
- **Automatic Fallback:** Once admissions close, citizens automatically switch to local heuristic decision making (`LLMDecisionMade.payload.provider = 'heuristic'`). Zero unhandled exceptions or crashes.

---

## 4. Emergency Revocation Protocol

If any anomalous behavior occurs during the trial, the operator can abort paid inference instantly via two independent mechanisms:

### Method A: Process Environment Revocation
```bash
# Clear or unset the approval environment variable
unset CIV_APPROVE_PAID_RUN
```
Any subsequent request tick fails closed immediately as `paid requests are not approved`.

### Method B: Runtime Operator Abort
```typescript
// Invoking revoke() aborts all in-flight requests and locks the gate
gate.revoke("Operator manual emergency abort");
```
- In-flight HTTP requests receive immediate `AbortSignal` cancellation.
- Ongoing and future ticks fall back to deterministic heuristics.
- All already-persisted events and token totals remain intact in SQLite and JSON session files.

---

## 5. Audit Schema & Receipt Requirements

Every single API interaction during the trial must generate a cryptographic-grade verifiable record.

### 5.1 JSON Session File (`citizen-sessions.json`)
```json
{
  "__envelope__": {
    "version": 1,
    "runId": "trial-2026-XX-XX-XXXX",
    "totalSpentUsd": 0.00421500,
    "totalRequests": 4,
    "heldUsd": 0.00000000,
    "closed": false
  },
  "gpt-a": {
    "citizenId": "gpt-a",
    "family": "gpt",
    "assignedModel": "gpt-4o-mini-2024-07-18",
    "totalSpentUsd": 0.00215000,
    "requestCount": 2,
    "inputTokens": 3200,
    "outputTokens": 240
  },
  "claude-a": {
    "citizenId": "claude-a",
    "family": "claude",
    "assignedModel": "claude-3-5-haiku-20241022",
    "totalSpentUsd": 0.00206500,
    "requestCount": 2,
    "inputTokens": 2800,
    "outputTokens": 220
  }
}
```

### 5.2 SQLite Event Store (`civilization.db`)
Each decision is recorded in the immutable `events` table:
- `event_type`: `'LLMDecisionMade'`
- `actor_id`: `'gpt-a'` or `'claude-a'`
- `payload`:
  ```json
  {
    "provider": "openai-responses",
    "model": "gpt-4o-mini-2024-07-18",
    "promptTokens": 1600,
    "completionTokens": 120,
    "costUsd": 0.001075,
    "goal": "gather_food",
    "priority": 0.8
  }
  ```

---

## 6. Formal Request for Owner Approval

To schedule and execute this 1v1 technical trial, the owner must provide signed authorization matching this template:

```markdown
### Owner Technical Trial Authorization
- **Approved Run ID:** `trial-YYYY-MM-DD-01`
- **Source Commit SHA:** `<HEAD_SHA>`
- **Max Total Spend:** $1.00 USD
- **Max Requests:** 20
- **Approved Citizens:** gpt-a (gpt-4o-mini-2024-07-18), claude-a (claude-3-5-haiku-20241022)
- **Signature:** `<OWNER_SIGNATURE>`
```

Until this explicit block is provided, the runtime remains locked in offline simulation mode.
