/** Shapes of the provider keys this project uses, for a key that is not in the caller's list. */
const KEY_SHAPES = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|(?<=\bBearer )[A-Za-z0-9._~+/=-]{8,}/g;

/** For observer records. Replaces the given secrets, and anything shaped like a provider key. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  // A broken key can be printed with its line break escaped, so its longer parts are removed as well.
  const forms = secrets.flatMap((secret) => [
    secret.trim(),
    ...secret.split(/[\s\p{Cc}]+/u).filter((part) => part.length >= 8),
  ]);
  // Longest first, so a secret that contains another is removed whole.
  for (const secret of forms.sort((a, b) => b.length - a.length))
    if (secret) result = result.split(secret).join("[REDACTED]");
  return result.replace(KEY_SHAPES, "[REDACTED]");
}

/** Removes secrets from what an error says, keeping the error itself: its class and status decide what happens next. */
export function redactError(error: unknown, secrets: readonly string[] = []): unknown {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? redactSecrets(error, secrets) : error;
  }
  const message = redactSecrets(error.message, secrets);
  const stack = error.stack && redactSecrets(error.stack, secrets);
  const cause = error.cause === error ? undefined : redactError(error.cause, secrets);
  if (message === error.message && stack === error.stack && cause === error.cause) return error;
  try {
    error.message = message;
    error.stack = stack;
    if (cause !== error.cause) error.cause = cause;
    return error;
  } catch {
    // Some platform errors cannot be changed.
    return Object.assign(new Error(message), { ...error, name: error.name });
  }
}
