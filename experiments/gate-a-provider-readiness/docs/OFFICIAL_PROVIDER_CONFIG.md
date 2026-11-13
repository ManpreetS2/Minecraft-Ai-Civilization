# Official Provider Configuration & Model Verification Audit

> **Classification:** Specification, Lifecycle & Model Allowlist Verification (Round 7 Mission 1)  
> **Status:** AUDITED (Offline Only — Zero Live Calls Authorized)  
> **Target Providers:** OpenAI API & Anthropic Messages API  

---

## 1. Executive Summary

This document provides the authoritative audit of official model identifiers, authentication contracts, snapshot immutability, pricing schedules, and usage metadata for all configured providers under the Minecraft AI Civilization runtime (`@civ/cognition`).

Every configured model identifier in `packages/cognition/src/cloud-prices.ts` is explicitly evaluated against public provider API specifications and published lifecycle/deprecation tables. We strictly distinguish **documented model support** in provider documentation from **individual user/account access** (e.g., tier requirements, organization enablement, credit balance, and rate limit quotas).

Zero paid requests are authorized or executed as part of this audit.

---

## 2. OpenAI Provider Audit

### 2.1 Transport & Authentication
- **Endpoint Protocol:** HTTPS POST to official endpoints (`/v1/chat/completions` or `/v1/responses`).
- **Auth Header:** `Authorization: Bearer <KEY>`
- **Credential Format Enforcement:**
  - Validated by `assertOpenAiCredential` (`isOpenAiApiKeyFormat`), requiring valid OpenAI Platform API key format (`sk-proj-...` or `sk-...`).
  - **Fail-Closed Rejections:** Claude keys (`sk-ant-api03-...`), session JWTs (`eyJ...`), browser tokens, and whitespace/malformed strings fail closed before any network dispatch.

### 2.2 Model Allowlist Verification (`OPENAI_ALLOWED_MODELS`)

| Model Identifier in Code | Verification Status | Published List Price (per 1M tokens) | Documented Lifecycle & Notes |
|:---|:---:|:---:|:---|
| `gpt-6-luna` | **VERIFIED** | $0.10 input ($0.01 cached) / $0.50 output | Released official OpenAI model; context 1,050,000 tokens (standard tier limit <= 272K enforced by registry); requires explicit reasoning `effort` (`none`, `low`, `medium`, `high`, `xhigh`, `max`); reasoning tokens count inside output. Official replacement for the GPT-4o and GPT-4.1 families. |
| `gpt-4o-mini-2024-07-18` | **DEPRECATED** | $0.15 input / $0.60 output | Deprecated pinned snapshot (notice 2026-10-14, shutdown 2027-01-14). Replacement is `gpt-6-luna`. |
| `gpt-4o-mini` | **DEPRECATED** | $0.15 input / $0.60 output | Deprecated alias (notice 2026-10-14, shutdown 2027-01-14). |
| `gpt-4o-2024-08-06` | **DEPRECATED** | $2.50 input / $10.00 output | Deprecated pinned snapshot (notice 2026-10-14, shutdown 2027-01-14). |
| `gpt-4o` | **DEPRECATED** | $2.50 input / $10.00 output | Deprecated alias (notice 2026-10-14, shutdown 2027-01-14). |
| `gpt-4.1-mini` | **DEPRECATED** | $0.40 input / $1.60 output | Deprecated model (notice 2026-10-14, shutdown 2027-01-14). |
| `gpt-4.1` | **DEPRECATED** | $2.00 input / $8.00 output | Deprecated model (notice 2026-10-14, shutdown 2027-01-14). |

### 2.3 Account Entitlement vs. Model Validity
While `gpt-6-luna` is the documented production replacement model and `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, and `gpt-4.1-mini` remain accessible until their scheduled deprecation shutdown on 2027-01-14, individual OpenAI API organization accounts require appropriate tier access and usage limits. Prior to any live operator-approved trial, account permission should be confirmed via read-only model discovery (`GET /v1/models`) without inference spend.

### 2.4 Response Identity Binding & Token Accounting
- **Identity Binding (R1/R1b):** Settled response must contain a non-empty string `model` matching the requested model family or exact alias. Missing, null, or mismatched model names close admissions with an unverified hold (`closeForUnknownUsage`).
- **Usage Metadata (R3):**
  - Requires safe non-negative integer `usage.prompt_tokens` and `usage.completion_tokens`.
  - Detail aliases (`prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens`) must satisfy subset invariants (`cached <= input`, `reasoning <= output`).

---

## 3. Anthropic Claude Provider Audit

### 3.1 Transport & Authentication
- **Endpoint Protocol:** HTTPS POST to `https://api.anthropic.com/v1/messages`.
- **Required Headers:**
  - `Authorization: Bearer <KEY>` (primary form required by transport; `x-api-key` is legacy fallback)
  - `anthropic-version: 2026-10-21` (required header)
  - `anthropic-workspace-id: <workspace-id>` (required when using keys not scoped to a workspace; workspace-scoped key is recommended)
  - `content-type: application/json`
- **Credential Format Enforcement:**
  - Validated by `assertClaudeCredential` (`isClaudeApiKeyFormat`), requiring valid Claude Console API key format (`sk-ant-api03-...`).
  - **Fail-Closed Rejections:** OpenAI keys (`sk-proj-...`), synthetic prefixes (`synthetic-...`), and malformed strings fail closed.

### 3.2 Claude Model Lifecycle & Active Generation (Claude 5.5)

Per Anthropic's published model overview and deprecation schedules, previous generation Claude 3 and Claude 3.5 models are retired:
- `claude-3-5-sonnet-20241022` — **Retired October 28, 2025**
- `claude-3-opus-20240229` — **Retired January 5, 2026**
- `claude-3-5-haiku-20241022` — **Retired February 19, 2026**
- `claude-3-haiku-20240307` — **Retired April 20, 2026**

These retired identifiers must **NOT** be recommended or configured for live deployment.

The active production generation is the **Claude 5.5 family**, configured in `packages/cognition/src/cloud-prices.ts`:

| Model Identifier in Code | Verification Status | Published List Price (per 1M tokens) | Documented Lifecycle & Notes |
|:---|:---:|:---:|:---|
| `claude-haiku-5-5` | **VERIFIED** | $0.10 input / $0.50 output | Active Claude 5.5 family model. Published rate applies up to 100K input tokens. Ideal for fast citizen reflex/reasoning. |
| `claude-sonnet-5-5` | **VERIFIED** | $2.00 input / $10.00 output | Active Claude 5.5 family model. Primary balanced tier for complex spatial and architectural planning. |
| `claude-opus-5-5` | **VERIFIED** | $4.00 input / $20.00 output | Active Claude 5.5 family model. Premium high-capacity reasoning model. |

### 3.3 Account Entitlement & Pre-Flight Verification
Claude 5.5 model identifiers are documented in Anthropic's model overview. Account-level access depends on organization tier and workspace provisioning. Before any live trial:
1. Operators must inspect account permissions via read-only model discovery (`GET /v1/models`) without inference spend.
2. If account access is restricted to specific snapshot variants or sub-tiers, exact live API identifiers must be verified immediately before trial scheduling.
3. If an assigned model identifier is rejected by the provider endpoint, the runtime immediately fails closed with zero retries.

---

## 4. Production Safety & Dispatch Allowlist Invariants

1. **Strict Credential Separation:**
   - Citizen `gpt-a` must read `KEY_GPT_A`.
   - Citizen `claude-a` must read `KEY_CLAUDE_A`.
   - No credential sharing across citizens. Shared credentials fail closed.
2. **Double Authorization Boundary:**
   - Both `CIV_APPROVE_PAID_RUN` environment variable AND `PaidRequestApproval` runtime object must match the current experiment `runId`.
   - Default state is fail-closed denial (`PaidRequestGate.denyAll()`).
3. **Session Continuity & Hard Proposed Ceilings:**
   - Session stores persist total consumed tokens, billed USD, and request counts across agent restarts.
   - Proposed trial limits (e.g., $1.00 USD spend, 20 requests) strictly prevent unmeasured or runaway inference.
   - Any unknown usage response triggers an immediate unverified hold and halts paid admissions cluster-wide.
