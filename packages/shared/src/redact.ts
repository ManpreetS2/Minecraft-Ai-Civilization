import { inspect } from "node:util";

/** Shapes of the provider keys this project uses, for a key that is not in the caller's list. */
const KEY_SHAPES = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|(?<=\bBearer )[A-Za-z0-9._~+/=-]{8,}/g;

/** The login in an address: between "//" and the last "@" before the path. */
const ADDRESS_LOGIN = /(?<=\/\/)[^\s/?#]+(?=@)/g;

/** Anything shorter is no real key, and removing it would garble ordinary words. */
const SHORTEST_SECRET = 8;

/** For observer records. Replaces the given secrets, and anything shaped like a provider key. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  // A broken key can be printed with its line break escaped, or cut there, so those forms are removed as well.
  const forms = secrets.flatMap((secret) => [
    secret.trim(),
    JSON.stringify(secret.trim()).slice(1, -1),
    ...secret.split(/[\s\p{Cc}]+/u),
  ]);
  // Longest first, so a secret that contains another is removed whole.
  for (const secret of forms.sort((a, b) => b.length - a.length))
    if (secret.length >= SHORTEST_SECRET) result = result.split(secret).join("[REDACTED]");
  return result.replace(KEY_SHAPES, "[REDACTED]");
}

const UNSAFE = "error details could not be made safe to record";
const MAX_LINKED_ERRORS = 50;

/**
 * Removes secrets from what an error says, keeping the error itself: its class and status decide what happens next.
 * Never throws: the caller still has a request to settle and record. When the error cannot be made safe, a fixed text
 * takes its place, with only its HTTP status.
 */
export function redactError(error: unknown, secrets: readonly string[] = []): unknown {
  try {
    return redactValue(error, secrets, new Set());
  } catch {
    return Object.assign(new Error(UNSAFE), readableStatus(error));
  }
}

/** Only a plain stored number counts: a computed or unreadable one could say anything, so it is left out. */
function readableStatus(error: unknown): { status?: number; httpStatus?: number } {
  const kept: { status?: number; httpStatus?: number } = {};
  if (!(typeof error === "object" && error !== null)) return kept;
  for (const name of ["status", "httpStatus"] as const) {
    try {
      const value: unknown = Object.getOwnPropertyDescriptor(error, name)?.value;
      if (Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 599)
        kept[name] = value as number;
    } catch {
      // Unreadable, so not known.
    }
  }
  return kept;
}

function redactValue(value: unknown, secrets: readonly string[], seen: Set<unknown>): unknown {
  const clean = (text: string) => redactSecrets(text, secrets).replace(ADDRESS_LOGIN, "[REDACTED]");
  if (typeof value === "string") return clean(value);
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return value;
  if (!(value instanceof Error)) {
    // Kept only if nothing it prints holds a secret.
    const printed = [
      String(value),
      inspect(value, { depth: 10, maxArrayLength: Infinity, maxStringLength: Infinity }),
    ];
    return printed.every((text) => clean(text) === text) ? value : clean(printed[1]!);
  }
  if (seen.has(value)) return value;
  if (seen.size >= MAX_LINKED_ERRORS) return UNSAFE;
  seen.add(value);

  const changes: Record<string, unknown> = {};
  const fields = value as unknown as Record<string, unknown>;
  for (const name of new Set(["message", "stack", "cause", "errors", ...Object.keys(value)])) {
    const before = fields[name];
    const after =
      name === "errors" && Array.isArray(before)
        ? redactList(before, secrets, seen)
        : redactValue(before, secrets, seen);
    if (after !== before) changes[name] = after;
  }
  try {
    for (const [name, after] of Object.entries(changes)) fields[name] = after;
    return value;
  } catch {
    // Some errors cannot be changed. The copy keeps its plain fields, such as a status.
    const copy = new Error(String(changes.message ?? value.message));
    for (const [name, before] of Object.entries(value))
      if (typeof before !== "object" && typeof before !== "function")
        (copy as unknown as Record<string, unknown>)[name] = changes[name] ?? before;
    copy.name = value.name;
    return copy;
  }
}

function redactList(list: unknown[], secrets: readonly string[], seen: Set<unknown>): unknown[] {
  const after = list.map((item) => redactValue(item, secrets, seen));
  return after.every((item, index) => item === list[index]) ? list : after;
}
