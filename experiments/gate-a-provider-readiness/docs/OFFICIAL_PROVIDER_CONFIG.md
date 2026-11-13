# Official Provider Configuration & Model Verification Audit

> **Classification:** Specification and Model Allowlist Verification (Round 7 Mission 3)  
> **Status:** AUDITED (Offline Only — Zero Live Calls Authorized)  
> **Target Providers:** OpenAI API & Anthropic Messages API  

---

## 1. Executive Summary

This document verifies the official model identifiers, authentication contracts, snapshot immutability, pricing schedules, and usage metadata for all configured providers under the Minecraft AI Civilization runtime (`@civ/cognition`).

Every configured model identifier in `packages/cognition/src/cloud-prices.ts` is explicitly evaluated against public provider API specifications. Any undocumented or speculative model identifier is flagged **UNVERIFIED** with an official, documented alternative proposed.

---

## 2. OpenAI Provider Audit

### 2.1 Transport & Authentication
- **Endpoint Protocol:** HTTPS POST to official endpoints (`/v1/chat/completions` or `/v1/responses`).
- **Auth Header:** `Authorization: Bearer <KEY>`
- **Format Requirements:**
  - Modern Project Keys: `sk-proj-[A-Za-z0-9_-]{48,}` (Enforced by `assertOpenAiCredential`).
  - Legacy User Keys: `sk-[A-Za-z0-9]{48}`.
  - **Fail-Closed Rejections:** Claude keys (`sk-ant-api03-...`), session JWTs (`eyJ...`), browser tokens, and whitespace/malformed strings fail closed before any network dispatch.

### 2.2 Model Allowlist Verification (`OPENAI_ALLOWED_MODELS`)

| Model Identifier in Code | Verification Status | Official List Price (per 1M tokens) | Documented Alternative | Notes & Snapshot Guarantees |
|:---|:---:|:---:|:---|:---|
| `gpt-4o-mini-2024-07-18` | **VERIFIED** | $0.15 input / $0.60 output | *(None needed — canonical)* | Official pinned snapshot. Deterministic behavior; structured output support. |
| `gpt-4o-mini` | **VERIFIED** | $0.15 input / $0.60 output | `gpt-4o-mini-2024-07-18` | Alias pointing to the latest mini snapshot. Pinned snapshot preferred for trials. |
| `gpt-4o-2024-08-06` | **VERIFIED** | $2.50 input / $10.00 output | *(None needed — canonical)* | Official pinned snapshot. 100% reliability for strict `json_schema` response format. |
| `gpt-4o` | **VERIFIED** | $2.50 input / $10.00 output | `gpt-4o-2024-08-06` | Alias pointing to the current 4o release. Pinned snapshot preferred for trials. |
| `gpt-4.1-mini` | **UNVERIFIED** | N/A (Speculative list price in code) | `gpt-4o-mini-2024-07-18` | Speculative/unreleased model identifier. Prohibited from live dispatch. |
| `gpt-4.1` | **UNVERIFIED** | N/A (Speculative list price in code) | `gpt-4o-2024-08-06` | Speculative/unreleased model identifier. Prohibited from live dispatch. |
| `gpt-6-luna` | **UNVERIFIED** | N/A (Speculative list price in code) | `gpt-4o-mini-2024-07-18` / `gpt-4o-2024-08-06` | Speculative/unreleased model identifier. Prohibited from live dispatch. |

### 2.3 Response Model Verification & Fail-Closed Unknown Usage
- **Identity Binding (R1/R1b):** Returned response `model` property must be a non-empty string and must match the requested model family or exact alias. Missing or wrong model names close the budget gate with an unverified hold (`closeForUnknownUsage`).
- **Usage Metadata (R3):**
  - Requires safe non-negative integer `usage.prompt_tokens` and `usage.completion_tokens`.
  - Detail aliases (`prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens`) must satisfy subset invariants (`cached <= input`, `reasoning <= output`).

---

## 3. Anthropic Claude Provider Audit

### 3.1 Transport & Authentication
- **Endpoint Protocol:** HTTPS POST to `https://api.anthropic.com/v1/messages`.
- **Required Headers:**
  - `x-api-key: <KEY>`
  - `anthropic-version: 2023-06-01`
  - `content-type: application/json`
- **Format Requirements:**
  - Standard API Key: `sk-ant-api03-[A-Za-z0-9_-]{80,}` (Enforced by `assertClaudeCredential`).
  - **Fail-Closed Rejections:** OpenAI keys (`sk-proj-...`), synthetic prefixes (`synthetic-...`), and malformed strings fail closed.

### 3.2 Model Allowlist Verification (`CLAUDE_ALLOWED_MODELS`)

| Model Identifier in Code | Verification Status | Official List Price (per 1M tokens) | Documented Alternative | Notes & Snapshot Guarantees |
|:---|:---:|:---:|:---|:---|
| `claude-haiku-5-5` | **UNVERIFIED** | N/A (Speculative rate in code) | `claude-3-5-haiku-20241022` ($0.80 input / $4.00 output) or `claude-3-haiku-20240307` ($0.25 input / $1.25 output) | Fictional/unreleased model identifier. Must not be dispatched to real vendor endpoints. |
| `claude-sonnet-5-5` | **UNVERIFIED** | N/A (Speculative rate in code) | `claude-3-5-sonnet-20241022` ($3.00 input / $15.00 output) | Fictional/unreleased model identifier. Prohibited from live dispatch. |
| `claude-opus-5-5` | **UNVERIFIED** | N/A (Speculative rate in code) | `claude-3-opus-20240229` ($15.00 input / $75.00 output) | Fictional/unreleased model identifier. Prohibited from live dispatch. |

### 3.3 Official Production Configuration Proposal
Before any live owner-approved paid trial is attempted, `packages/cognition/src/cloud-prices.ts` should formally adopt documented official Claude snapshot identifiers:
1. `claude-3-5-haiku-20241022` (Fast, cost-efficient citizen reasoning).
2. `claude-3-5-sonnet-20241022` (High-capability complex planning).
3. Pinned snapshot dates prevent breaking behavior changes mid-experiment.

---

## 4. Per-Citizen Isolation & Budget Enforcement Constraints

1. **Strict Credential Separation:**
   - Citizen `gpt-a` must read `KEY_GPT_A`.
   - Citizen `claude-a` must read `KEY_CLAUDE_A`.
   - No credential sharing across citizens. If two citizens detect identical credentials, startup fails closed.
2. **Double Authorization Boundary:**
   - Both `CIV_APPROVE_PAID_RUN` environment variable AND `PaidRequestApproval` runtime object must match the current experiment `runId`.
   - Default state is fail-closed denial (`PaidRequestGate.denyAll()`).
3. **Session Continuity & Hard Capping:**
   - Session stores persist total consumed tokens, billed USD, and request counts across agent restarts.
   - Reaching either the $1.00 USD spend ceiling or 20-request ceiling permanently halts paid inference and falls back to deterministic local heuristics (`LLMDecisionMade.payload.provider = 'heuristic'`).
