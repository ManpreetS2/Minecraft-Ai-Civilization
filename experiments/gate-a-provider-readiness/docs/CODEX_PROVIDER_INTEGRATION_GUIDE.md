# Codex Provider Integration Guide: Owner Approval Gating & AgentManager Wiring

**Status:** CANDIDATE UNDER REVIEW (MERGE CANDIDATE)  
**Primary Target Platform:** Windows Native (Secondary: macOS development)  
**Provider Branch:** `fix/r6-provider-hardening` (PR #171)  
**Related PRs / Issues:** Codex PR #180, Issue #181, PR #178, PR #173  

---

## 1. Overview & Objective

This guide provides **Codex** with the exact provider-side interface contracts and integration patterns to connect `AgentManager` with the unified `PaidRequestGate` on PR #171.

Following the PR Consolidation Policy (Issue #181), provider safety repairs are contained strictly within provider/cognition-owned files (`packages/cognition/src/routing/` and `openai-responses.ts`). No manager or chest files were modified.

---

## 2. Shared Owner Approval Gate Interface

### A. Construction & Lifecycle

The gate requires dual authorization:
1. An explicit in-code `PaidRequestApproval` record.
2. The environment variable `CIV_APPROVE_PAID_RUN` matching the approval's `runId`.

```typescript
import {
  PaidRequestGate,
  PAID_RUN_APPROVAL_ENV,
  type PaidRequestApproval,
} from "@civ/cognition/routing";

// Construct an approved gate (e.g. at trial launch):
const approval: PaidRequestApproval = {
  ownerApprovalReference: "owner-approval-ref-12345",
  runId: runId,
  maxRequests: 20, // Total attempts across all citizens
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};

const gate = PaidRequestGate.fromApproval(approval, {
  env: process.env, // Must match process.env[PAID_RUN_APPROVAL_ENV] === runId
});

// Emergency stop / Owner revocation:
gate.revoke("owner-emergency-stop");
```

### B. Revocation Semantics

- Calling `gate.revoke(reason)` permanently invalidates the gate.
- It immediately aborts `gate.signal` (`AbortSignal`), cancelling any active in-flight network dispatch or retry delay.
- It causes any subsequent `gate.take()` or `gate.refusal()` calls to refuse with `"paid request approval was revoked: <reason>"`.
- Requests refused *before send* are refunded cleanly to the budget (0 hold, 0 spend).
- Requests interrupted *after transmission* preserve their attempt bound in durable `unverifiedHoldUsd`, preventing untracked spend.

---

## 3. Connecting the Gate to `AgentManager` & `CitizenProviderRegistry`

### A. Registry Options Injection

`CitizenRegistryOptions` explicitly supports injection of `gate`:

```typescript
import {
  CitizenProviderRegistry,
  type CitizenRegistryOptions,
} from "@civ/cognition/routing";

export type CitizenRegistryOptions = {
  runId: string;
  assignments: readonly CitizenAssignment[];
  experiment: { maxConcurrency: number; maxRequestsPerRun: number; spendAllowanceUsd: number };
  resolveSecret: (ref: CredentialRef) => string | undefined;
  fetchImpl?: FetchLike;
  claudeTransportFor?: (assignment: CitizenAssignment, apiKey: string) => ClaudeMessagesTransport;
  allowPaidRequests?: boolean;
  retryBaseDelayMs?: number;
  store?: CitizenSessionStore;
  onEvidence?: (entry: DecisionEvidence) => void;
  ids?: () => string;
  now?: () => Date;
  /** Unified owner approval gate for emergency stop, run-id authorization, and spend control. */
  gate?: PaidRequestGate;
  approval?: PaidRequestApproval;
};
```

When building `CitizenProviderRegistry` inside `AgentManager`:
```typescript
const registry = new CitizenProviderRegistry({
  runId,
  assignments,
  experiment: {
    maxConcurrency: 4,
    maxRequestsPerRun: 20,
    spendAllowanceUsd: 1.00,
  },
  resolveSecret: (ref) => process.env[ref.env],
  gate, // <-- Injected shared PaidRequestGate
  allowPaidRequests: options.allowPaidRequests ?? false,
  store: sessionStore,
});
```

### B. Behavior Across Citizens & Transports

- **GPT Citizens (`gpt-a`, `gpt-b`):** The shared `gate` is checked before attempt 1 and before each retry. If missing in a paid environment (`!fetchImpl && allowPaidRequests`), dispatch is blocked.
- **Claude Citizens (`claude-a`, `claude-b`):** The shared `gate` is checked on both the provider level and the SDK transport level (`createClaudeSdkTransport`). 
  - `ClaudeMessagesTransport.ownsGate: true`: For SDK transports, the transport owns the network gate. The provider checks `gate.refusal()` during preflight/retry backoff, while `guardedFetch` calls `gate.take()` at the network boundary. This guarantees **exactly 1 gate attempt per request** (no double counting).
  - `ClaudeMessagesTransport.ownsGate: false` (or undefined): For custom or injected transports, `ClaudeMessagesProvider` calls `gate.take()` directly, guaranteeing that injected transports cannot bypass owner approval or exceed ceilings. If `paid: true` and no gate is configured, it fails closed with `"A PaidRequestGate is required for paid Claude requests"`.
- **Shared Request Ceiling:** All citizens share the same `maxRequests` envelope. When the ceiling is reached, excess attempts are refused without billing.

---

## 4. Decision Correlation ID & Runtime Decision Binding

Codex's `manager.ts` and `qa/round8-interface/desired.test.ts` require decision correlation and run-id attribution:
```typescript
it("model-derived dispatch carries its actual provider decision correlation rather than only citizen/time", async () => { ... });
```

### A. `runtimeDecisionBinding(decision)` (WeakMap Binding)

PR #171 exports `runtimeDecisionBinding` and type `RuntimeDecisionBinding` from `@civ/cognition/routing`:
```typescript
import {
  runtimeDecisionBinding,
  type RuntimeDecisionBinding,
} from "@civ/cognition/routing";

// Whenever a decision is returned from session.decide():
const binding = runtimeDecisionBinding(decision);
// Returns:
// {
//   runId: string;
//   citizenId: string;
//   correlationId: string;
//   provider: string;
//   model: string;
//   decidedAt: string;
// }
```

In `AgentManager`, this allows binding the decision out-of-band without modifying the decision object structure or schema:
```typescript
const binding = runtimeDecisionBinding(decision);
store.append({
  type: "ActionStarted",
  citizenId,
  payload: {
    actionId,
    source: "llm",
    runId: binding?.runId ?? session.runId,
    decisionCorrelationId: binding?.correlationId,
    goal: decision.goal,
  },
});
```

### B. Session `runId` Getter

Each `CitizenCognitionSession` exposes `session.runId` matching the parent registry's configured `runId`.

### C. Via `onEvidence` callback & `registry.evidenceLog()`:

1. **Via `onEvidence` callback:**
   When initializing `CitizenProviderRegistry`:
   ```typescript
   const registry = new CitizenProviderRegistry({
     ...,
     onEvidence: (entry: DecisionEvidence) => {
       // entry.correlationId is the unique UUID generated for this decision dispatch
       // entry.seq is the monotonic evidence sequence number
       // entry.citizenId is the citizen ID
     },
   });
   ```

2. **Via `registry.evidenceLog()`:**
   `registry.evidenceLog()` returns all `DecisionEvidence` entries. The latest completed decision for a citizen has:
   ```typescript
   const latestEvidence = registry.evidenceLog()
     .filter(e => e.citizenId === citizenId && e.outcome === "decided")
     .at(-1);
   const correlationId = latestEvidence?.correlationId;
   ```

---

## 5. Verification Commands on Native Windows

Run these commands in PowerShell from the repository root to verify complete system readiness:

```powershell
# 1. Full Workspace Tests
pnpm test

# 2. Provider AI & Security Regression Suites
pnpm test:ai
pnpm test:security

# 3. Provider Adversarial Gate Suite
pnpm exec vitest run packages/cognition/src/routing/provider-gate-adversarial.test.ts

# 4. Claude 1 Independent QA Suite (89 tests)
pnpm exec vitest run qa/gate-a-provider-r4

# 5. Typecheck & Lint
pnpm typecheck
pnpm lint

# 6. Default-Deny Preflight Checks (Both must exit code 1)
pnpm provider:preflight
pnpm provider:preflight --fake-live

# 7. Offline 2v2 Rehearsal (Must exit code 0)
pnpm provider:2v2-rehearsal
```

---

## 6. Zero Merge Conflict Guarantee & Integration Resolution

In round 8 interface planning, 6 file-level conflict points between PR #171 and PR #180 were analyzed:

1. **`packages/agent-core/src/manager.ts`**:
   - **Resolution:** Retain Codex's version from PR #180. PR #171 exports `runtimeDecisionBinding` and `runId()` on `CitizenCognitionSession`, providing the exact contract `manager.ts` consumes without requiring any changes to `manager.ts` from PR #171.
2. **`AUTHENTICATION_FEASIBILITY.md`**:
   - **Resolution:** Retain the verified Bearer authentication and model capability documentation from PR #171.
3. **`OPERATOR_CHECKLIST.md`**:
   - **Resolution:** Keep the complete operator safety checklist from PR #171, ensuring all preflight and gate instructions are preserved.
4. **`gate-a-readiness-report.json`**:
   - **Resolution:** Retain the complete offline verification report from PR #171.
5. **`provider-harness.ts`**:
   - **Resolution:** Retain the 2v2 multi-citizen rehearsal runner from PR #171.
6. **`runner.ts`**:
   - **Resolution:** Retain the offline rehearsal runner from PR #171.

- **Zero Overlapping Production Logic:** PR #171 isolates provider-side safety to `packages/cognition/src/routing/` and `openai-responses.ts`.
- **Zero Collision with Codex Integration:** PR #171 does not touch `packages/agent-core/src/manager.ts`, `packages/agent-core/src/skills/`, or chest storage services.
- **Git Merge Status:** Clean compatibility when merging Codex's `origin/test/round8-trial-interface` and PR #171.
