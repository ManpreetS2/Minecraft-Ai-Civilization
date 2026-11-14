# Provider Integration Readiness Package for Codex (Round 4 Reconciliation)

> [!IMPORTANT]
> **GATE REQUIREMENT: INDEPENDENT CLAUDE 1 AUDIT & ROUND 6 VERIFICATION**  
> Round 4 provider safety repairs resolved all defects identified across PR #107 (D1/D2 credentials & model identity), PR #108 (B1–B3 budget lifecycle & envelope integrity), PR #110 (simulated-evidence provenance), and PR #122 (preflight sanitization & rehearsal provenance).  
> **Claude 1 independent QA audited the stack in PR #152 (`qa/r4-independent-verification` @ `d31b74c`).**
> Round 6 provider engineering has cleared all narrow blockers (R1/R1b missing/non-string model, R2 snapshot calendar validation, R3 token detail subset aliases, R4 hold reconciliation on restart, R5 dual-deletion documentation, R6 synthetic network dispatch prevention, R7 source provenance & git dirty status, R8 simulated counter separation, R9 preflight fake-live unification, R10 safe rehearsal receipts persistence).
> All 89 probes in Claude 1's test suite now pass (89/89, 0 failures, 0 residuals remaining). Four-citizen (2v2) offline rehearsal is implemented and verified.

---

## 1. Executive Summary & Purpose

This package provides **Codex** with a structured, verified integration handoff of the reconciled GPT/Claude provider infrastructure. It specifies the exact commits, configuration, compatibility audit across active PRs, post-integration verification commands, and a strict classification of approved versus provisional components in alignment with the authoritative **Minecraft AI Civilization Charter** (`project.md`).

### Three-Step Sequence
Per the authoritative root `project.md` charter, development and demonstration follow a strict three-step sequence:
1. **Step 1 — Solo Scripted Disposable Paper Smoke:**
   A single citizen (Atlas) connects alone to an isolated Paper server (`25567`, RCON `25577`), verifies food gathering, drowning avoidance, bed navigation, curfew, and clean exit. Runs with local heuristic/offline decisions (`LLM_PROVIDER=none`).
2. **Step 2 — Controlled Owner-Authorized GPT/Claude Technical Trial:**
   A separate, strictly capped infrastructure trial using two citizens (1 GPT + 1 Claude). Scope is strictly limited to provider connectivity, token telemetry, emergency stop, and credential segregation under a $1.00 / 20-request ceiling.
3. **Step 3 — Full 2v2 Public Demonstration:**
   Locked first public demonstration is **exactly 2 independent GPT-family citizens vs 2 independent Claude-family citizens for 60 continuous real-world minutes** (three complete Minecraft day/night cycles at normal 20 TPS). Atlas/Maya/Theo was a historical snapshot and is NOT a fixed three-citizen public-demo roster.

---

## 2. Component Classification Matrix

| Component | Branch / PR | Head SHA | Status | Audit Authority | Notes |
|:---|:---|:---|:---:|:---:|:---|
| **Evidence Validator** | `fix/evidence-validator-complete-journal-binding` (PR #94) | `da0e1ff9e7e84647467ac335a7ded698f5f8fdc3` | **APPROVED (Offline Only)** | Claude 2 (PR #101) | Canonical offline evidence validator. Do NOT duplicate or merge PR #100. |
| **Provider Safety Baseline** | `fix/gate-a-provider-safety` (PR #98) | `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99` | **SUPERSEDED by Round 4** | Gemini High | Base provider safety, PaidRequestGate, session continuity. |
| **Provider Hardening & Trial Plan** | `fix/gate-a-provider-hardening` (PR #106) | `e5c10c24c25f4bf390f70db2bdf1be710a300d89` | **MERGED into Round 4** | Gemini High | 11 hardening edge-case tests and technical trial plan. |
| **Offline Preflight CLI** | `fix/gate-a-offline-preflight` (PR #114) | `d7659074b88d8b9ba5791c6e1ff6aa628d05260d` | **MERGED into Round 4** | Gemini High | Preflight CLI with exit codes 0/1/2. |
| **Offline Rehearsal Suite** | `fix/gate-a-offline-rehearsal` (PR #117) | `33e43b196a299d9b55c701868b6626e419fe5664` | **MERGED into Round 4** | Gemini High | 9-phase 2-citizen offline rehearsal runner. |
| **Round 4 Safety Repairs** | `fix/r4-m4-provider-integration` (PR #148) | `f1a2130` (+ follow-up blocker fixes) | **PROVISIONAL FOR REVIEW** | Claude 1 QA (#152): CHANGES REQUIRED (narrow) | Claimed #107/#108/#110/#122 repairs verified offline. Not merge-ready until blockers cleared; not for live/paid use. |

---

## 3. Exact Provider Implementation Commits Required

To integrate the complete provider readiness stack, review the stacked Round 4 draft PRs ending at `fix/r4-m4-provider-integration` (PR #148):
- **PR #98 baseline**: `2b7f1e1`
- **PR #106 hardening**: `ced132b`, `9a35dd0`, `e5c10c2`
- **PR #114 preflight**: `d765907`
- **PR #117 rehearsal**: `33e43b1`
- **Round 4 Mission 1 (Credentials & Models)**: `84a293c`
- **Round 4 Mission 2 (Budget Lifecycle)**: `8d9a99e`
- **Round 4 Mission 3 (Preflight & Provenance)**: `94d3db1`
- **Round 4 Mission 4 (Reconciliation & Handoff)**: Current commit

---

## 4. Multi-PR Compatibility Audit

### A. PR #84 (`integration/v1-staging-with-pr80`)
- **Status**: Compatible.
- **Audit**: PR #84 combined earlier action cancellation fixes and initial provider scaffolding. PR #98 builds upon and refines that cognition infrastructure without touching the action cancellation code in `packages/agent-core/src/skills/`.

### B. PR #88 (`fix/chest-transfer-abandonment`)
- **Status**: Fully Compatible (No Conflicts).
- **Audit**: PR #88 modifies chest interaction and item withdrawal cancellation in `packages/agent-core/src/skills/chest.ts`. PR #98 modifies cognition routing in `packages/cognition/src/routing/` and `openai-responses.ts`. Their codebases are strictly orthogonal.

### C. PR #94 (`fix/evidence-validator-complete-journal-binding`)
- **Status**: Fully Compatible (No Overlap).
- **Audit**: PR #94 is contained strictly inside `experiments/evidence-validator/` and `tools/tsconfig.json`. PR #98 does not touch `experiments/evidence-validator/`. The validator operates on completed signed journals post-run, while PR #98 governs runtime request dispatch.

### D. Paper Smoke Implementation (PR #97 / PR #105 / PR #111 / PR #115)
- **Status**: Structurally Compatible with Enforced Charter Isolation.
- **Audit**: Paper smoke validates **Step 1** of the charter (solo Atlas Minecraft bot connecting to a local Paper server with local/heuristic decision making). Provider technical trial is **Step 2** of the charter. The two share the `AgentManager` and `MinecraftBody` contracts, but Step 1 runs with `LLM_PROVIDER=none` or local heuristic, never touching paid endpoints or requiring `PaidRequestApproval`.

---

## 5. Potential Integration Conflicts & Resolution Guide

### 1. Decision Attribution in `LLMDecisionMade` Events
- **Contract**: When a citizen uses local heuristic fallback, `LLMDecisionMade.payload.provider` is `'heuristic'`. When primary models decide, the provider is `'openai-responses'` or `'anthropic-messages'`.
- **Resolution**: Do NOT assume `payload.provider` always matches the assigned cloud provider name. Event consumers must handle `'heuristic'`.

### 2. `PaidRequestGate` in `CitizenProviderRegistry`
- **Contract**: A `PaidRequestGate` is required when paid/live requests are enabled. When `allowPaidRequests` is false and an offline `fetchImpl`/simulated transport is supplied, the gate may be omitted for offline composition.
- **Resolution**: For owner-authorized trials, pass `PaidRequestGate.fromApproval(...)`. For offline tests, either omit the gate under `allowPaidRequests: false` or pass `PaidRequestGate.denyAll()`. If a gate is present and unapproved, cloud admissions fail closed.

### 3. Session Store Lifetime & Multi-Run Accounting
- **Contract**: `CitizenProviderRegistry` loads and flushes cumulative accounting to `CitizenSessionStore`.
- **Resolution**: Do NOT recreate new session files per tick or per run if continuity is desired. Point `sessionStore` to a stable JSON path (`createJsonFileCitizenSessionStore`) to prevent budget resets across agent restarts.

### 4. Explicit Model Identity & Reasoning Effort
- **Contract**: `gpt-6-luna` requires explicit `effort: 'low' | 'medium' | 'high'`, Structured Outputs (`json_schema`), and strict model identity verification on settled replies. Swapped model aliases fail closed.
- **Resolution**: Ensure Luna configurations specify `effort` and do not pass `temperature`.

---

## 6. Required Configuration, Fixtures, and Mocks

### A. Environment Variables
```bash
# Authorization Gate (matches approval.runId; unset = fail-closed)
CIV_APPROVE_PAID_RUN="trial-run-id"

# Separate Credentials (never shared across citizens)
KEY_GPT_A="sk-proj-..."
KEY_CLAUDE_A="sk-ant-api03-..."
```

### B. Offline Simulation Fixtures
When running integration tests offline, use the verified simulated harnesses:
- `GateAOfflineHarness` in `experiments/gate-a-provider-readiness/src/provider-harness.ts`
- `SimulatedOpenAiTransport` & `SimulatedClaudeTransport` in `experiments/gate-a-provider-readiness/src/simulated-transports.ts`
- `openaiWire()` and `claudeWire()` wire format helpers

---

## 7. Post-Integration Verification Commands for Codex

After integrating the commits into the target branch, Codex should execute this exact test sequence to verify monorepo health:

```bash
# 1. Complete workspace typecheck (all 14 projects)
pnpm typecheck

# 2. Workspace linting
pnpm lint

# 3. Workspace build
pnpm build

# 4. Live-Readiness Regression suite (36 RR assertions) & Hardening suite (11 assertions)
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts \
  qa/gate-a-provider/test/live-readiness-regressions.test.ts \
  qa/gate-a-provider/test/provider-safety-hardening.test.ts

# 5. Core Cognition & Preflight test suite (36 tests)
pnpm exec vitest run packages/cognition/src/routing/preflight.test.ts

# 6. Two-Citizen Offline Rehearsal Vitest suite (9 tests)
pnpm exec vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts \
  experiments/gate-a-provider-readiness/test/two-citizen-offline-rehearsal.test.ts

# 7. Fail-closed Preflight CLI checks
pnpm provider:preflight             # MUST exit with code 1 (NOT_APPROVED)
pnpm provider:preflight --fake-live # MUST exit non-zero / NOT_READY with syntheticFixtures=true (never authorizes paid dispatch)

# 8. Two-Citizen Offline Rehearsal CLI run
pnpm provider:rehearsal             # MUST exit with code 0 (9/9 phases PASS)

# 9. Four-Citizen (2v2) Offline Rehearsal Vitest suite (Mission 4)
pnpm exec vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts \
  experiments/gate-a-provider-readiness/test/four-citizen-offline-rehearsal.test.ts

# 10. Four-Citizen (2v2) Offline Rehearsal CLI run
pnpm provider:2v2-rehearsal         # MUST exit with code 0 (9/9 phases PASS)

# 11. Claude 1 Independent Verification Suite (89 tests)
pnpm exec vitest run --config qa/gate-a-provider-r4/vitest.config.ts

# 12. QA Gate A Provider 98 suite (D1/D2 verification and B1-B3 budget lifecycle - 36 tests)
pnpm exec vitest run --config qa/gate-a-provider-98/vitest.config.ts \
  qa/gate-a-provider-98/test/verify-pr98.test.ts \
  qa/gate-a-provider-98/test/budget-lifecycle.test.ts \
  qa/gate-a-provider-98/test/superseded-expectations.test.ts

# 13. QA Gate A Provider 117 suite (Preflight & Rehearsal audit - 42 tests)
pnpm exec vitest run --config qa/gate-a-provider-117/vitest.config.ts \
  qa/gate-a-provider-117/test/preflight.test.ts \
  qa/gate-a-provider-117/test/rehearsal.test.ts

# 14. QA Gate A Citizens Independence suite (14 tests)
pnpm exec vitest run --config qa/gate-a-citizens/vitest.config.ts \
  qa/gate-a-citizens/test/independence.test.ts
```

---

## 8. Four-Citizen (2v2) Offline Provider Rehearsal

The locked public milestone requires **2 independent GPT-family citizens vs 2 independent Claude-family citizens for 60 continuous real-world minutes**.

The deterministic offline rehearsal runner (`runFourCitizenOfflineRehearsal()`) exercises this exact 4-citizen topology offline without network or paid API access:
- **Citizens**: `gpt-a`, `gpt-b` (GPT family) vs `claude-a`, `claude-b` (Claude family).
- **Phases Covered (9/9 PASS)**:
  1. *Concurrent Decisions*: 4 simultaneous parallel ticks dispatched with zero deadlocks under shared concurrency limit.
  2. *Prompt & Memory Isolation*: Strict 4-way isolation across inventories, private episodic memories, and scratchpads.
  3. *Provider Routing & Credentials*: 4 distinct endpoints and unique format-valid keys (`KEY_GPT_A`, `KEY_GPT_B`, `KEY_CLAUDE_A`, `KEY_CLAUDE_B`).
  4. *Store Event Persistence*: Decisions and evidence logged with exact citizen, family, and provider attribution.
  5. *Heuristic Fallback Distinction*: Fallback decisions attributed honestly to `heuristic` (0 paid provider calls).
  6. *Restart Budget Persistence*: Multi-citizen session file carries cumulative spend and request counts across restarts; dropping any citizen record refuses startup.
  7. *Emergency Revocation Drill*: Operator `gate.revoke()` cleanly aborts in-flight dispatches and blocks subsequent calls across all 4 citizens.
  8. *Fail Closed on Unknown Usage*: Missing/corrupt usage on any citizen closes admissions cluster-wide.
  9. *Graceful Shutdown*: Drains pending ops and persists complete records on disk.

---

## 9. Live 2v2 Unverified Properties (Explicit Constraints)

The following properties CANNOT be proven offline and explicitly require a live, owner-authorized trial with genuine vendor credentials, active network connectivity, and a physical Paper Minecraft server:

1. **Real Network Latency & HTTP 429 Concurrency Backoff**:
   Simulated transports respond with synthetic delays. Real vendor endpoints (OpenAI / Anthropic) impose dynamic TCP latency, HTTP 429 rate limit backoff headers (`retry-after-ms`), and connection resets under concurrent 4-citizen load.
2. **Real Model Token Usage & Billing Variance**:
   Real models (e.g. `gpt-4o`, `gpt-4.1`, `claude-3-5-sonnet`) produce variable token counts and proprietary reasoning/cache token distributions that cannot be simulated deterministically offline.
3. **Physical Server Tick Rate (20 TPS) & Physics Simulation**:
   Offline harnesses use synthetic body observations. Real Mineflayer bots connecting to Paper 1.21.11 must survive real server physics, chunk loading, mob pathfinding, collision, drowning, and hunger depletion.
4. **Multi-Agent In-Game Communication**:
   Inter-citizen spatial whispers, public chat broadcasts, and shared chest arbitration on a live Paper server require end-to-end game packet roundtrips.
5. **Irrecoverable Session Loss (R5 Limit)**:
   If both the `__envelope__` header and individual citizen records are deleted from disk, application logic cannot recover lost historical spend. Session files must be protected via filesystem permissions and external backups.
