import type { CitizenRegistryOptions } from "@civ/cognition/routing";

export type ClaudeTransportFactory = NonNullable<CitizenRegistryOptions["claudeTransportFor"]>;

/**
 * THE SEAM for live Claude citizens. No live Claude Messages transport is wired here yet, so the demo
 * refuses to start a Claude citizen. To wire one, return a factory that builds a transport from the
 * citizen's assignment and API key. The transport must set `paid: true`; the demo then puts every
 * attempt behind the paid-request gate.
 */
export function liveClaudeTransportFactory(): ClaudeTransportFactory | undefined {
  return undefined;
}
