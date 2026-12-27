/** Plain next steps for the person who runs a paid demo. A citizen never sees any of this. */

const NEW_RUN =
  "Press Ctrl+C and make the report. Another run needs a new runId and its own approval.";
const AGAIN = "Press Ctrl+C, fix it, then start the same run again.";

const ADVICE: ReadonlyArray<[reason: RegExp, advice: string]> = [
  [
    /^cloud admissions closed for this run/,
    `The cost of a request is unknown, so this run asks no more. ${NEW_RUN}`,
  ],
  [/spend allowance cannot cover/, `The dollar limit of this run is reached. ${NEW_RUN}`],
  [
    /request budget exhausted|request ceiling is used up/,
    `The request limit of this run is reached. ${NEW_RUN}`,
  ],
  [/approval has expired/, `The time in "expiresAt" has passed. ${AGAIN}`],
  [/^Claude HTTP 401\b/, `The key is wrong, expired or turned off. ${AGAIN}`],
  [
    /\(credit_balance_too_low\)/,
    `The Claude account has no credit left. Look at Billing in the Claude Console. ${AGAIN}`,
  ],
  [
    /\(key_has_no_workspace\)/,
    `This key belongs to the whole organization. Make a key for one workspace. ${AGAIN}`,
  ],
  [
    /\(own_spend_limit_reached\)/,
    `Claude has reached a spend limit you set yourself. Raise it under Limits in the Claude Console, or wait until it resets. ${AGAIN}`,
  ],
  [/^Claude HTTP 402\b/, `Look at Billing in the Claude Console. ${AGAIN}`],
  [
    /^Claude HTTP 403\b/,
    `This key may not do this. Look at its workspace in the Claude Console. ${AGAIN}`,
  ],
  [/^Claude HTTP 404\b/, "Claude does not know the model in the demo file. Press Ctrl+C."],
  [
    /\(enforced_spend_limit_reached\)/,
    "The Claude account has reached its monthly limit. Press Ctrl+C.",
  ],
  [
    /^Claude HTTP (408|409|429|5\d\d)\b/,
    "Nothing. Claude is busy or has a problem, and the next decision tries again.",
  ],
  [
    /^Claude request failed with no response/,
    "Claude did not answer in time. Check the internet if this goes on; the next decision tries again.",
  ],
];

/** What to do about this reason for a missing decision, or undefined when there is nothing useful to say. */
export function adviceFor(reason: string): string | undefined {
  return ADVICE.find(([pattern]) => pattern.test(reason))?.[1];
}
