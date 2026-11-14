# Owner Authorization Package (Proposal): 1v1 Technical Trial (Step 2)

> [!CAUTION]
> **PROPOSAL AND AUDIT SPECIFICATION ONLY — ZERO PAID CALLS ARE PRE-AUTHORIZED**  
> This document specifies the proposed operational boundaries, proposed budget ceilings, native-Windows emergency procedures, and safety prerequisites for a future **Step 2 controlled technical trial**.  
> **No live network or paid inference is authorized. The real 1v1 trial remains STRICTLY BLOCKED until native-Windows Paper execution (resolving Issue #176) and independently reviewed combined provider/runtime safety.**

---

## 1. Platform Hierarchy & Prerequisites Checklist

### 1.1 Platform Hierarchy
- **Windows 11 Native:** Primary execution, testing, and production runtime platform.
- **macOS:** Secondary development reference only. PR #164 macOS smoke does not satisfy Windows execution requirements.

### 1.2 Prerequisites Checklist
Before owner authorization can be considered or scheduled, all of the following prerequisites must be verified green:

- [ ] **Charter Step 1 Complete (Solo Scripted Paper Smoke on Windows Native):**
  - Solo citizen (Atlas) connects alone on an isolated Paper server on Windows native under heuristic decision-making (`LLM_PROVIDER=none`).
  - **Accurate Step 1 Scope:** The scripted solo smoke demonstrates physical connection, bounded navigation, wood gathering, crash/restart lock recovery, and clean exit without unhandled exceptions. **It does NOT demonstrate or claim food acquisition, shelter building, bed navigation, curfew adherence, or autonomous civilization behavior.**
  - **Port & RCON Invariants:** Complies strictly with the Paper safety package (`construction-experiment-guard`). Explicitly forbids protected ports `25565`, `25566`, `25567`, `25575`, and `25577`. **Setting RCON credentials or enabling RCON is strictly forbidden.**
  - Windows-native process and world lock ownership (Issue #176) is completely resolved.
- [ ] **Combined Runtime Integration Verified (Resolving Codex #180 Gaps):**
  - Codex PR #180 identified that the standalone `PaidRequestGate` is not yet wired across the combined `AgentManager` for shared emergency revocation across both provider families (remaining RED in `qa/round8-interface/desired.test.ts`).
  - Shared owner revoke, decision-to-action causal binding, and normal physical success joins must be integrated and verified before live execution.
- [ ] **Provider Offline Verification Complete (Round 7):**
  - Full workspace passes `pnpm test` on Windows native (217 files, 2,565+ tests).
  - Claude 1 independent QA suite (`qa/gate-a-provider-r4`) passes 100% (89/89 tests).
  - Four-citizen (2v2) deterministic rehearsal passes 100% (9/9 phases).
  - Preflight CLI fails closed (`pnpm provider:preflight` exits with code 1).
- [ ] **Exact Git Source Baseline:**
  - Implementation lineage base: `4361194b4eb520b7a68aba38b567d0d53e34d9ba` (PR #171). Exact tested repair SHA and independent verdict are recorded on issue #191; this template does not grant approval.
  - Integration Head: Exact signed commit of PR #171.

---

### Owner stop and recovery contract

`manager.stop()` invalidates the current run's approval. That run or approval reference cannot dispatch again, including with `rebootApproved`. A genuinely new run **and** independently authorized new approval reference may reuse the durable session store without deleting it. Old revocations remain in the authorization journal; citizen identity, cumulative request/spend accounting and unresolved holds remain binding. A new approval does not reset the cumulative budget or clear an accounting/persistence failure.

`stopCitizen()` cancels and suspends only the selected citizen; it does not revoke the shared approval. A full owner emergency stop remains global. Manager and registry must use the same gate object; distinct objects are refused even if their approval fields match. An ordinary authorized crash restart of an unrevoked run requires `rebootApproved` and retains the original request ceiling.

Malformed state and missing history fail closed. The store is not a hostile-host boundary: deleting both accounting and authorization history cannot be distinguished from fresh provisioning. A stranded authorization lock requires owner recovery. These contracts have offline coverage; neither this template nor authored green tests grant independent approval or authorize a live launch.

## 2. Proposed Trial Scope: 1v1 Controlled Infrastructure Scope

This proposed technical trial is strictly limited to proving **transport telemetry, credential separation, token accounting, and emergency stop**. It does NOT attempt full civilization gameplay.

| Citizen ID | Family | Assigned Model Identifier | Secret Env Variable | Role / Community |
|:---|:---:|:---|:---|:---|
| `gpt-a` | `gpt` | `gpt-4o-mini-2024-07-18` | `KEY_GPT_A` | North Community |
| `claude-a` | `claude` | `claude-haiku-5-5` | `KEY_CLAUDE_A` | South Community |

### Strict Isolation Rules
1. `KEY_GPT_A` and `KEY_CLAUDE_A` must contain distinct, non-overlapping credentials.
2. If either key is missing, malformed, or detected on the opposite citizen, the cluster fails closed immediately.
3. Private scratchpads, inventories, and memory facts never cross community boundaries.
4. **Active Generation Models Only:** Claude models must use the active Claude 5.5 generation (`claude-haiku-5-5`). Retired Claude 3/3.5 models (`claude-3-5-haiku-20241022`, etc.) are prohibited. Account entitlement must be verified via read-only model discovery before trial initiation.

---

## 3. Proposed Safety & Spend Ceilings

The following limits are **proposed ceilings submitted for owner review**, NOT previously authorized funds:

```json
{
  "proposedMaxSpendUsd": 1.00,
  "proposedMaxRequests": 20,
  "proposedMaxConcurrency": 2,
  "perRequestTimeoutMs": 15000,
  "maxRetries": 1
}
```

- **Spend Limit:** If total cumulative spend reaches the proposed **$1.00 USD**, the admission gate closes permanently.
- **Request Limit:** If total requests across both citizens reach **20 requests**, the admission gate closes permanently.
- **Fail-Closed on Corrupt Metadata (R1/R3):** If any response omits model identity, returns an unverified model, or provides invalid token counts, admissions close immediately with an unverified hold.
- **Automatic Fallback:** Once admissions close, citizens automatically switch to local heuristic decision making (`LLMDecisionMade.payload.provider = 'heuristic'`). Zero unhandled exceptions or crashes.

---

## 4. Real Native-Windows Emergency Revocation Protocol

### 4.1 Shell Variable Ineffectiveness Notice
In Windows, unsetting a shell variable (e.g. `$env:CIV_APPROVE_PAID_RUN = $null` in PowerShell or `set CIV_APPROVE_PAID_RUN=` in CMD) does **NOT** dynamically mutate the inherited environment block of an already-running Node.js process. It does not stop in-flight HTTP requests.

### 4.2 Verified Out-of-Process Native-Windows Emergency Termination
To instantly halt an executing run on Windows, operators must use native process termination commands:

**PowerShell (Run as Administrator or process owner):**
```powershell
# Terminate by Process ID (PID displayed at startup)
Stop-Process -Id <PID> -Force

```

**Windows Command Prompt:**
```cmd
# Forcefully terminate the process tree
taskkill /F /PID <PID> /T
```

**Important Disclosure:**
Forcefully terminating the local process (via `Stop-Process -Id <PID> -Force` or `taskkill /F /PID <PID> /T`) stops local execution and halts future requests. However, a killed process does not stop a request the vendor already received: in-flight requests already transmitted over the network may still complete and be billed by the vendor. Local session records maintain an unverified attempt hold, not what the vendor billed.

### 4.3 Runtime Revocation Status & Known Codex #180 Limitations
- Within `@civ/cognition`, `PaidRequestGate.revoke("reason")` aborts in-flight network requests that hold the gate's `AbortSignal` and flips `gate.isRevoked() = true`.
- **Known Runtime Gap (Codex PR #180):** In the combined `AgentManager` runtime, `PaidRequestGate` is not yet wired across both provider families (remaining RED in `qa/round8-interface/desired.test.ts`).
- Therefore, out-of-process process kill (`Stop-Process` / `taskkill /F /T`) remains the **only guaranteed emergency stop** until shared runtime integration is implemented and verified.

---

## 5. Audit Schema & Receipt Boundaries

Local JSON session files and SQLite event records generated by the runtime are **local accounting, rehearsal, and debugging logs**. They are **NOT** cryptographically authenticated Paper/provider world evidence. Cryptographic proof requires post-run Ed25519-signed journal attestation bound to a genuine Paper server instance.

### 5.1 Local JSON Session File (`citizen-sessions.json`)
```json
{
  "__envelope__": {
    "schemaVersion": 1,
    "spendAllowanceUsd": 1.00,
    "maxRequests": 20,
    "spendUsd": 0.004215,
    "heldUsd": 0.000000,
    "requestsUsed": 4,
    "lastRunId": "trial-2026-XX-XX-XXXX",
    "updatedAt": "2026-11-13T23:00:00.000Z"
  },
  "gpt-a": {
    "schemaVersion": 1,
    "runId": "trial-2026-XX-XX-XXXX",
    "citizenId": "gpt-a",
    "citizenName": "Atlas",
    "family": "gpt",
    "model": "gpt-4o-mini-2024-07-18",
    "sessionId": "session-gpt-a",
    "decisions": 2,
    "account": {
      "requests": 2,
      "estimatedSpendUsd": 0.002150,
      "unverifiedHoldUsd": 0.000000,
      "inputTokens": 3200,
      "outputTokens": 240
    }
  },
  "claude-a": {
    "schemaVersion": 1,
    "runId": "trial-2026-XX-XX-XXXX",
    "citizenId": "claude-a",
    "citizenName": "Boreas",
    "family": "claude",
    "model": "claude-haiku-5-5",
    "sessionId": "session-claude-a",
    "decisions": 2,
    "account": {
      "requests": 2,
      "estimatedSpendUsd": 0.002065,
      "unverifiedHoldUsd": 0.000000,
      "inputTokens": 2800,
      "outputTokens": 220
    }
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
    "goal": "gather_food",
    "reason": "Replenish hunger",
    "provider": "openai-responses",
    "transport": "live"
  }
  ```

> [!NOTE]
> Detailed per-call token counts (`promptTokens`, `completionTokens`), latency, and cost estimates are durably recorded in `DecisionEvidence` (`registry.evidenceLog()`) and in `citizen-sessions.json` under citizen `account`. The simulation event store records high-level causal decision intent (`goal`, `reason`, `provider`, `transport`) for simulation replay without bloating the event stream with transport-level token accounting.

---

## 6. Formal Template for Future Owner Approval

If and when all prerequisites (including Windows Paper smoke and combined runtime revoke wiring) are achieved, owner authorization must be provided explicitly using this template:

```markdown
### Owner Technical Trial Authorization (Future Step 2)
- **Approved Run ID:** `trial-YYYY-MM-DD-01`
- **Source Commit SHA:** `<VERIFIED_HEAD_SHA>`
- **Authorized Spend Ceiling:** $1.00 USD (or lower)
- **Authorized Request Ceiling:** 20 requests
- **Approved Citizens:** gpt-a (gpt-4o-mini-2024-07-18), claude-a (claude-haiku-5-5)
- **Prerequisites required before approval (not verified by this template):** Owner-authorized solo Windows Paper smoke PASS and independently reviewed shared revoke PASS
- **Owner Signature:** `<OWNER_SIGNATURE>`
```

Until this explicit signed authorization is provided, the runtime remains locked in offline simulation mode.
