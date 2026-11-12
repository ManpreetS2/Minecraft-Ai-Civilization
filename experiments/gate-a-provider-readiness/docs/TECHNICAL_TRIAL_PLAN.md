# Controlled GPT/Claude Technical Trial: Operational Readiness Plan

**Document Path:** `experiments/gate-a-provider-readiness/docs/TECHNICAL_TRIAL_PLAN.md`  
**Authoritative Charter:** Root `project.md`  
**Purpose:** Pre-trial specification, safety bounds, and verification matrix for the eventual owner-authorized provider technical trial.  
**Operating Boundary:** Offline verified. Real Paper processes, paid inference requests, and genuine credentials remain prohibited without explicit written owner authorization.

---

## 1. Sequence & Preconditions: Gate A to Demonstrations

Per the authoritative charter in root `project.md` (November 1, 2026), the engineering progression follows an immutable three-step sequence. Steps must not be inverted, conflated, or skipped:

```mermaid
flowchart LR
    A["Step 1: Solo Scripted Disposable Paper Smoke<br/>(One citizen physical survival & curfew)"] --> B["Step 2: Controlled Owner-Authorized GPT/Claude Technical Trial<br/>(Separate, capped GPT/Claude accounting & safety)"]
    B --> C["Step 3: Full 2v2 Public Demonstration<br/>(Locked 60-minute 2 GPT vs 2 Claude demo)"]
```

1. **Step 1 — Solo Scripted Disposable Paper Smoke:**
   A single citizen (Atlas) connects alone to an isolated Paper server (`25567`, RCON `25577`, `world-lab-civilization.sqlite`), acquires food legitimately, avoids drowning, navigates to a real bed, observes curfew, sleeps, and shuts down cleanly. Offline tests alone do not close Gate A.
2. **Step 2 — Controlled Owner-Authorized GPT/Claude Technical Trial (This Document):**
   A separate, owner-authorized, strictly capped infrastructure trial using two citizens (1 GPT + 1 Claude). Its scope is **strictly limited to provider connectivity, token accounting, emergency stop, and credential segregation**. It is **not** a Minecraft survival acceptance test, social benchmark, or gameplay challenge.
3. **Step 3 — Full 2v2 Public Demonstration:**
   Only after Steps 1 and 2 are independently verified, the locked first public demonstration is evaluated. Per the authoritative root `project.md` charter, the locked first public demo is **exactly 2 independent GPT-family citizens vs 2 independent Claude-family citizens for 60 continuous real-world minutes** of autonomous survival in a shared Minecraft world (targeting three complete day/night cycles at normal 20 TPS). Atlas/Maya/Theo represents a historical snapshot and is NOT a fixed three-citizen public-demo roster.

---

## 2. Infrastructure Trial vs. Survival Acceptance

It is vital to distinguish between provider infrastructure verification and Minecraft survival acceptance:

| Dimension | Step 2: Provider Technical Trial (Here) | Step 1 & Gate B: Minecraft Survival Acceptance |
| :--- | :--- | :--- |
| **Primary Goal** | Verify model adapters, dual routing, token telemetry, emergency stop | Verify physical bot movement, pathfinding, food acquisition, curfew, shelter |
| **Success Metric** | 0 credential leaks, exact token counts, fail-closed holds on mismatch/errors | Survival across 3 day/night cycles without drowning, starvation, or death |
| **Inference Mode** | Bounded paid requests under strict owner approval | Planned cognition decisions feeding deterministic skills |
| **Duration Assumption** | **Zero duration guarantees.** (A 20-request ceiling must NOT be assumed to span 15–20 minutes; deliberation intervals vary by event pacing and cooldowns) | 60 continuous real-world minutes at 20 TPS |

---

## 3. Credential & Platform Policy

### Platform Accounts vs. Consumer Web Subscriptions
The runtime rejects consumer credentials fail-closed:
- **Consumer Web Subscriptions:** ChatGPT Plus, ChatGPT Pro, ChatGPT Team, Claude Pro, and Claude Team are web/chat subscriptions only. They **do not** include API developer platform access or API keys.
- **Required Platform Accounts:** API keys must be explicitly provisioned from first-party developer platform consoles with prepaid credits:
  - **OpenAI Platform:** `platform.openai.com` (API key: `sk-proj-...` or standard `sk-...`).
  - **Anthropic Console:** `console.anthropic.com` (API key: `sk-ant-api03-...`).
- **Enforced Format Guards:**
  - `isOpenAiApiKeyFormat`: Strictly rejects browser session tokens (`sess-...`), JWT session tokens (`eyJ...`), Claude keys (`sk-ant-`), and empty strings.
  - `isClaudeApiKeyFormat`: Strictly rejects Claude Code OAuth tokens (`sk-ant-oat...`), admin tokens (`sk-ant-admin...`), and non-Platform keys.

---

## 4. Controlled Technical Trial Envelope

The trial is locked within hard programmatic constraints enforced by `PaidRequestGate` and `CloudBudgetGate`:

| Guard Parameter | Hard Ceiling | Implementation Code Enforcing Guard |
| :--- | :--- | :--- |
| **Spend Allowance** | **$1.00 USD** | `CloudBudgetGate.tryAdmit` (`spendUsd + attemptBoundUsd > spendAllowanceUsd`) |
| **Request Ceiling** | **20 requests total** | `PaidRequestGate.take` (`this.taken >= approval.maxRequests`) & `CloudBudgetGate` |
| **Max Concurrency** | **2 requests** | `CloudBudgetGate.tryAdmit` (`inFlight >= maxConcurrency`) |
| **Approval Expiry** | **30 minutes** | `PaidRequestGate.refusal` (`this.now().getTime() >= expires`) |
| **Request Timeout** | **15,000 ms (15 s)** | `CitizenAssignment.timeoutMs` & `AbortController` in provider adapters |
| **Retry Cap** | **1 retry** | `CitizenAssignment.maxRetries = 1` |

---

## 5. Source-to-Document Verification Matrix

Every variable, type, and method referenced in this plan is verified against the actual repository source code:

| Documented Item | Actual Code Symbol / Constant | Source File Reference | Verified Code Behavior |
| :--- | :--- | :--- | :--- |
| Approval Run Env | `PAID_RUN_APPROVAL_ENV` | `packages/cognition/src/routing/paid-request-gate.ts:9` | Constant `"CIV_APPROVE_PAID_RUN"`. Must equal `approval.runId`. |
| Approval Record | `PaidRequestApproval` | `packages/cognition/src/routing/paid-request-gate.ts:11-18` | Type: `{ ownerApprovalReference, runId, maxRequests, expiresAt }`. |
| Gate Refusal Checks | `PaidRequestGate.refusal()` | `packages/cognition/src/routing/paid-request-gate.ts:56-75` | Evaluates approval presence, matching env, expiry time, ceiling, and revocation. |
| Emergency Revoke | `PaidRequestGate.revoke()` | `packages/cognition/src/routing/paid-request-gate.ts:94-99` | Sets `revokedFor` and triggers `abortController.abort()` to cancel in-flight HTTP calls. |
| OpenAI Format Guard | `isOpenAiApiKeyFormat()` | `packages/cognition/src/routing/paid-request-gate.ts:119-127` | Rejects `eyJ...`, `sess-...`, `sk-ant-...`; enforces `^sk-[a-zA-Z0-9_-]{3,}$`. |
| Claude Format Guard | `isClaudeApiKeyFormat()` | `packages/cognition/src/routing/paid-request-gate.ts:133-135` | Enforces `^sk-ant-api\d*-\S+$`; rejects OAuth `sk-ant-oat...` and admin keys. |
| Budget Persistence | `CitizenSessionStore` | `packages/cognition/src/routing/citizen-registry.ts:112-117` | `saveEnvelope` / `loadEnvelope` persists cumulative accounting atomically to JSON file. |
| Fail-Closed Store | `CitizenProviderRegistry` | `packages/cognition/src/routing/citizen-registry.ts:439-443` | If `store.save` throws, `gate.close("... session accounting could not be persisted")` closes gate. |
| Heuristic Attribution | `decidedBy: "heuristic"` | `packages/cognition/src/routing/citizen-registry.ts:295, 303` | Local fallback stamps `decidedBy: "heuristic"`, passed to manager `LLMDecisionMade`. |
| Secret Leak Guard | `assertNoSecretLeak()` | `packages/cognition/src/openai-responses.ts:598-604` | Throws `"Refusing to process OpenAI payload that echoes the API key"` if key is in payload. |
| Model Integrity | `isSameOrSnapshot` | `packages/cognition/src/openai-responses.ts:433-438` | Settle check raises unknown-usage hold if served model does not match assigned model. |

---

## 6. Safety-Guarded Operator Procedure (Explicit Separate Workflow)

> [!CAUTION]
> To prevent accidental execution, commands below use dummy safe values (`DISABLED_PLACEHOLDER`) and require manual owner approval configuration.
> Do NOT copy-paste with real credentials into an automated terminal or CI runner.

### Step 1: Ephemeral Owner Approval Setup
```bash
# Explicit run identifier generated for this single test
export SIM_RUN_ID="trial-provider-check-$(date -u +%Y%m%d%H%M%S)"

# Owner approval variable MUST match the exact run ID
export CIV_APPROVE_PAID_RUN="${SIM_RUN_ID}"

# Verify the gate recognizes the variable before launching
pnpm exec tsx -e "
import { PaidRequestGate, PAID_RUN_APPROVAL_ENV } from './packages/cognition/src/routing/paid-request-gate.js';
const gate = PaidRequestGate.fromApproval({
  ownerApprovalReference: 'OWNER-AUTH-001',
  runId: process.env[PAID_RUN_APPROVAL_ENV] ?? '',
  maxRequests: 20,
  expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString()
});
console.log('Preflight Gate Check:', gate.snapshot);
if (!gate.snapshot.approved) process.exit(1);
"
```

### Step 2: Emergency Revoke Drill
During active execution, the operator maintains an emergency stop channel. Pressing `Ctrl+C` sends `SIGINT`, or calling:
```ts
gate.revoke("operator emergency stop: manual abort");
```
immediately:
1. Prevents any new requests from leaving the process across both GPT and Claude families.
2. Aborts in-flight network requests via `gate.signal`.
3. Cancels pending backoff retry timers before second attempts can be sent.
4. Leaves cumulative spend and denial metrics durable in the session store.

---

## 7. Dry-Run Verification Command

Before any live technical trial can be considered, the offline preflight and simulated rehearsal must pass completely:

```bash
# 1. Run all offline provider readiness scenarios
pnpm exec vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts

# 2. Run the 36 provider safety regressions
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/live-readiness-regressions.test.ts

# 3. Run the 11 edge-case safety hardening tests
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/provider-safety-hardening.test.ts
```
