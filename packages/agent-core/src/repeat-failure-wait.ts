/**
 * Smoke test 5: the same action failed the same way 40 times in one second. Identical failures are
 * now at least this far apart, so four a second at most. Only the timing changes: the result, and what is tried next, do not.
 */
import type { ActionResult } from "@civ/shared";

export const IDENTICAL_FAILURE_GAP_MS = 250;

const lastFailure = new WeakMap<object, { signature: string; at: number }>();

export async function spaceIdenticalFailures(
  body: object,
  attempt: string,
  result: ActionResult,
  signal?: AbortSignal,
): Promise<void> {
  if (result.success) {
    lastFailure.delete(body);
    return;
  }
  const signature = JSON.stringify([attempt, result.code, result.error]);
  const previous = lastFailure.get(body);
  if (previous?.signature === signature) {
    await pause(previous.at + IDENTICAL_FAILURE_GAP_MS - Date.now(), signal);
  }
  lastFailure.set(body, { signature, at: Date.now() });
}

/** Ends early when the citizen's action is cancelled. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
