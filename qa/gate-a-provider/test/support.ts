import { afterEach, beforeEach, expect, vi } from "vitest";
import { createEvent, type SimEvent } from "@civ/shared";
import { GateAOfflineHarness, DEFAULT_1V1_ASSIGNMENTS, type HarnessOptions } from "../../../experiments/gate-a-provider-readiness/src/provider-harness.js";

/**
 * Independent QA support for PR #80. The REAL AgentManager, CitizenProviderRegistry, OpenAI adapter, Claude adapter, and the real
 * @anthropic-ai/sdk run unmodified. Only the HTTP wire is simulated, and wire payloads here are written independently from the providers'
 * documented JSON (not the SDK-convenience shape PR #80's simulator emits), so a dependency on a non-wire field would be caught.
 * Nothing here has seen a real provider response. Prices below are the independently verified list prices (see README), not the repo's table.
 */
export { DEFAULT_1V1_ASSIGNMENTS, GateAOfflineHarness };

// --- independently derived prices (USD per token), from the providers' pricing pages as fetched 2026-11-09 -----------------------------
export const GPT4O_MINI = { in: 0.15e-6, out: 0.6e-6 };
export const HAIKU_55 = { in: 0.1e-6, out: 0.5e-6 }; // applies to prompts <= 100K tokens
export const cost = (p: { in: number; out: number }, i: number, o: number) => i * p.in + o * p.out;

export const DECISION = (goal = "gather_food", reason = "because") =>
  JSON.stringify({ goal, priority: 0.7, reason, targetCitizenId: null, communication: null });

/** Wire-accurate OpenAI Responses body: NO top-level `output_text` (that is an SDK convenience property, not JSON on the wire). */
export function openaiWire(opts: { text?: string; usage?: Record<string, unknown> | null; model?: string; status?: string; extraOutput?: unknown[]; serviceTier?: string } = {}): string {
  const body: Record<string, unknown> = {
    id: "resp_qa_0001",
    object: "response",
    created_at: 1_790_000_000,
    status: opts.status ?? "completed",
    model: opts.model ?? "gpt-4o-mini-2024-07-18",
    output: [
      ...(opts.extraOutput ?? []),
      { type: "message", id: "msg_qa_0001", status: "completed", role: "assistant", content: [{ type: "output_text", text: opts.text ?? DECISION(), annotations: [] }] },
    ],
    service_tier: opts.serviceTier ?? "default",
  };
  if (opts.usage !== null) {
    body.usage = opts.usage ?? { input_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens: 35, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 155 };
  }
  return JSON.stringify(body);
}

/** Wire-accurate Anthropic Messages body, including a leading adaptive-thinking block as Haiku 5.5 may emit. */
export function claudeWire(opts: { text?: string; usage?: Record<string, unknown> | null; model?: string; stopReason?: string; thinking?: boolean; content?: unknown[] } = {}): string {
  const body: Record<string, unknown> = {
    id: "msg_qa_0001",
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-haiku-5-5",
    content: opts.content ?? [...(opts.thinking ? [{ type: "thinking", thinking: "reasoning...", signature: "sig" }] : []), { type: "text", text: opts.text ?? DECISION("mine_stone") }],
    stop_reason: opts.stopReason ?? "end_turn",
    stop_sequence: null,
  };
  if (opts.usage !== null) body.usage = opts.usage ?? { input_tokens: 110, output_tokens: 28, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  return JSON.stringify(body);
}

const harnesses: GateAOfflineHarness[] = [];
export function install(): void {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const h of harnesses.splice(0)) await h.stop().catch(() => undefined);
  });
}
export function makeHarness(options: HarnessOptions = {}): GateAOfflineHarness {
  const h = new GateAOfflineHarness(options);
  harnesses.push(h);
  return h;
}
export async function ready(options: HarnessOptions = {}): Promise<GateAOfflineHarness> {
  const h = makeHarness(options);
  await h.init();
  return h;
}
/** Emit a real SimEvent on the manager's own EventBus: this drives the production death / disconnect / kick / respawn handlers. */
export function emit(h: GateAOfflineHarness, type: string, citizenId: string, payload: Record<string, unknown> = {}): SimEvent {
  const event = createEvent(type as never, payload as never, citizenId);
  h.manager.events.emit(event);
  return event;
}
export const withTimeout = (ms: number) => DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, timeoutMs: ms }));
export async function until(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export { expect };
