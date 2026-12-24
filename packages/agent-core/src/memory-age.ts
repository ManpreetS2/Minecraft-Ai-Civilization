/**
 * How long ago something happened, by the wall clock, so time the program was stopped counts.
 * Nothing when the time is missing, unreadable or later than now: no age is made up.
 */
export function ageText(at: string | undefined, now: number): string | undefined {
  const then = Date.parse(at ?? "");
  if (!(then <= now)) return undefined;
  const minutes = Math.floor((now - then) / 60_000);
  return minutes < 1
    ? "less than a minute ago"
    : minutes < 120
      ? `${minutes} minute${minutes === 1 ? "" : "s"} ago`
      : `${Math.floor(minutes / 60)} hours ago`;
}

/** Failure texts come from many places and have no limit of their own; one must not fill the model's request. */
const MAX_CONTENT = 300;

/** A memory as the citizen is told it: how long ago it happened, and for a repeat how often. */
export function rememberedText(
  memory: { content: string; times?: number; createdAt?: string },
  now: number,
): string {
  const ago = ageText(memory.createdAt, now);
  const content =
    memory.content.length > MAX_CONTENT
      ? `${memory.content.slice(0, MAX_CONTENT)}…`
      : memory.content;
  if (!memory.times || memory.times < 2) {
    return ago ? `${content} (${ago})` : content;
  }
  return `${content} (${memory.times} times${ago ? `, most recently ${ago}` : ""})`;
}
