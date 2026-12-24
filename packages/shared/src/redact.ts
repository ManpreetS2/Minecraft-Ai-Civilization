/** Shapes of the provider keys this project uses, for a key that is not in the caller's list. */
const KEY_SHAPES = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|(?<=\bBearer )[A-Za-z0-9._~+/=-]{8,}/g;

/** For observer records. Replaces the given secrets, and anything shaped like a provider key. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  // Longest first, so a secret that contains another is removed whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    if (secret.trim()) result = result.split(secret.trim()).join("[REDACTED]");
  return result.replace(KEY_SHAPES, "[REDACTED]");
}
