# Controlled GPT/Claude Technical Trial: Operational Readiness Plan

**Document:** `experiments/gate-a-provider-readiness/docs/TECHNICAL_TRIAL_PLAN.md`  
**Target:** First Owner-Authorized 1v1 Survival Trial (GPT vs Claude)  
**Status:** Operational Plan (Dry-Run Prepared — No Live API Calls or Real Credentials Used)  
**Prerequisites:** All 21 offline readiness scenarios verified; all 36 live-readiness regressions passing.

---

## 1. Executive Summary & Strict Preconditions

This document specifies the operational procedure for conducting the first live, owner-authorized 1v1 survival trial between a GPT citizen and a Claude citizen. 

> [!IMPORTANT]
> **Owner Authorization Prerequisite:**
> Real paid API calls and live Minecraft execution are strictly prohibited without prior written authorization from the repository owner.
> No paid calls or live credentials may be used during automated CI or regular development.

### Consumer Subscriptions vs. Developer Platform APIs
A critical operational distinction must be observed:
- **Consumer Web Subscriptions:** Consumer accounts (such as ChatGPT Plus, ChatGPT Pro, ChatGPT Team, Claude Pro, or Claude Team) provide web/browser access only. They **do not** provide developer API access or Platform API keys.
- **Required Platform Accounts:** API keys must be provisioned directly from first-party developer console platforms with separate prepaid credit:
  - **OpenAI:** `platform.openai.com` (Project API Key: `sk-proj-...` or standard secret key `sk-...`).
  - **Anthropic:** `console.anthropic.com` (Platform API Key: `sk-ant-api03-...`).
- **Strict Credential Validation:** The runtime strictly checks and rejects browser session tokens (`sess-...`), JWT session tokens (`eyJ...`), and Claude Code OAuth tokens (`sk-ant-oat...`) fail-closed at initialization.

---

## 2. Controlled Trial Envelope & Spending Ceilings

To eliminate financial or operational runaway risk, the trial operates under strict hard boundaries:

| Parameter | Capped Limit | Description |
| :--- | :--- | :--- |
| **Total Spend Allowance** | **$1.00 USD** | Cumulative ceiling across both citizens for the entire trial run |
| **Max Paid Requests** | **20 requests** | Max 10 requests per citizen (sufficient for ~15–20 minutes of survival) |
| **Max Concurrency** | **2 concurrent requests** | Strictly bounded to 1 in-flight request per citizen |
| **Approval Expiry Window** | **30 minutes** | Authorization expires automatically 30 minutes after issuance |
| **Per-Citizen Request Timeout** | **15,000 ms (15 s)** | Requests aborting after 15 s are recorded and held fail-closed |
| **Max Retry Limit** | **1 retry** | At most 1 backoff retry per failed request before engaging local fallback |

---

## 3. Environment & Gate Authorization Protocol

Before execution, the operator configures dedicated environment variables in an ephemeral, unlogged shell session.

### Environment Configuration
```bash
# 1. Ephemeral Run Identification
export TRIAL_RUN_ID="trial-1v1-live-$(date -u +%Y%m%d%H%M%S)"

# 2. Mandatory Owner Run Approval (Must match TRIAL_RUN_ID exactly)
export CIV_APPROVE_PAID_RUN="${TRIAL_RUN_ID}"

# 3. Optional Explicit Approval Expiry (ISO timestamp 30m in future)
export CIV_APPROVE_PAID_EXPIRES_AT="$(date -u -v+30m +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)"

# 4. First-Party Developer Platform Keys (Acquired from platform consoles)
export KEY_GPT_A="sk-proj-..."
export KEY_CLAUDE_A="sk-ant-api03-..."

# 5. Enable Paid Dispatch Flag
export CIV_ALLOW_PAID_REQUESTS="true"
```

If `CIV_APPROVE_PAID_RUN` is absent or does not match `TRIAL_RUN_ID`, `PaidRequestGate` immediately denies 100% of outgoing requests from both OpenAI and Anthropic transports without network egress.

---

## 4. Emergency Stop & Revocation Procedure

The operator maintains an active console to trigger immediate shutdown upon any anomalous event.

### Revocation Triggers
An emergency stop must be executed immediately if:
1. Cumulative spend approaches $0.80 USD (80% of budget cap).
2. Either citizen exhibits repetitive deliberation loops or rapid retry cycles.
3. Unexpected provider error codes (HTTP 401, 403, 429) or unknown service tiers occur.
4. Unintended Minecraft body behavior (teleporting, collision clipping, unauthorized inventory gain) is observed.

### Immediate Action Procedure
1. **Interactive Revocation (Console `Ctrl+C`):**
   Sends `SIGINT` to the process. The process aborts in-flight requests and drains state cleanly.
2. **Programmatic Revocation:**
   ```ts
   gate.revoke("Operator emergency stop: manual abort");
   ```
   Calling `revoke()` immediately:
   - Sets `gate.snapshot.revokedFor = "Operator emergency stop: manual abort"`.
   - Signals `gate.signal.abort()`, terminating all in-flight fetch/HTTP connections.
   - Halts pending retries during backoff delay before second wire request.
   - Denies all subsequent `take()` attempts across both provider families.
3. **Manager Stop:**
   ```ts
   await manager.stop();
   ```
   Drains background database tasks, flushes persisted events to SQLite, and closes sessions cleanly.

---

## 5. Telemetry, Event Logs & Verification Checks

During and after the trial, the operator audits the persisted records to ensure integrity:

### Expected Event Stream Records (`CivilizationStore`)
- `LLMDecisionMade`:
  - `citizenId`: `"gpt-a"` → `provider`: `"openai-responses"`.
  - `citizenId`: `"claude-a"` → `provider`: `"anthropic-messages"`.
  - If local fallback was engaged: `provider`: `"heuristic"`.
- `LLMSkipped`: Stamped if a call timed out or failed (recording exact error string).

### Citizen Independence Invariants
- **No Shared State:** `GPT_A` and `Claude_A` have separate private knowledge bags, separate memories, and isolated prompt contexts.
- **Credential Segregation:** OpenAI Project key is never presented to Claude; Anthropic key is never presented to OpenAI.
- **No Provider Cross-Fallback:** A failure on OpenAI never routes to Anthropic, and vice-versa.

---

## 6. Offline Proved vs. Real Capped Trial Properties

| System Property | Proved by Offline Suites (PR #98 & #106) | Requires Live Capped Trial |
| :--- | :---: | :---: |
| **JSON Schema & Decision Deserialization** | ✅ Fully Proved (Mock wire payloads) | Re-verified against live model output |
| **Unified Owner Gate & Revocation** | ✅ Fully Proved (Simulated abort & deny) | Re-verified with real socket teardown |
| **Durable Spend & Request Ceilings** | ✅ Fully Proved (File session store & restarts) | Re-verified with actual API responses |
| **Heuristic Fallback Attribution** | ✅ Fully Proved (Zero-credit verification) | Re-verified under actual network faults |
| **Model Mismatch Fail-Closed Holds** | ✅ Fully Proved (Alias swapping tests) | Re-verified against live model headers |
| **Live TLS / Network Egress** | ❌ Offline only (Network guarded) | Requires real capped trial |
| **Actual Token Billing Reconciliation** | ❌ Mock usage numbers | Reconciled against provider invoices |
| **Live Paper Server Tick Coexistence** | ❌ Mock body adapters | Requires real Paper 1.21.11 server |

---

## 7. Dry-Run Command Sequence (Zero Paid Calls / Mock Transport Only)

Before any owner-authorized trial, the operator executes the following dry-run command sequence. This tests the complete CLI, storage initialization, and accounting infrastructure using simulated transports with zero network calls:

```bash
# Step 1: Navigate to repository
cd /path/to/Minecraft-Ai-Civilization

# Step 2: Verify all offline readiness scenarios pass
pnpm exec vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts

# Step 3: Run the readiness runner in dry-run mode (outputs JSON report)
pnpm exec tsx experiments/gate-a-provider-readiness/src/runner.ts

# Step 4: Verify the 36 provider safety regressions pass
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/live-readiness-regressions.test.ts

# Step 5: Verify the 11 edge-case safety hardening tests pass
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/provider-safety-hardening.test.ts

# Step 6: Verify workspace typecheck, lint, and build pass cleanly
pnpm typecheck && pnpm lint && pnpm build
```

This sequence verifies 100% of the operational logic, accounting gates, and shutdown mechanisms without transmitting any data over the internet or incurring any financial charges.
