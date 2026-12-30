import { closedIn } from "@civ/minecraft-adapter";

export const INTERRUPTED_BY_THREAT = "INTERRUPTED_BY_THREAT" as const;

export const THREAT_CHECK_INTERVAL_MS = 500;
/** How a threat reason starts when the trigger was lost health rather than a hostile. */
export const DAMAGE_REASON = "Took damage";
const HOSTILE_RADIUS = 4;
const CREEPER_RADIUS = 8;
const DAMAGE_HEALTH_THRESHOLD = 10;

type WatchedBody = {
  nearbyEntities(maxDistance?: number): Array<{ name: string; hostile: boolean; distance: number }>;
  getBot(): { health?: number } | null | undefined;
};

export type ThreatWatch = { stop(): void; readonly tripped: boolean };

/** Why a threat applies right now, or undefined when the action may keep running. */
export function detectThreat(
  body: WatchedBody,
  lastHealth: number | undefined,
): { reason: string; health: number | undefined } | undefined {
  const bot = body.getBot();
  const health = bot?.health;
  // Nothing gets at a body with whole blocks all round, and running would only open them.
  const covered = bot != null && closedIn(bot as Parameters<typeof closedIn>[0]);
  const hostile = covered
    ? undefined
    : body
        .nearbyEntities(CREEPER_RADIUS)
        .find(
          (e) =>
            e.hostile &&
            (e.distance < HOSTILE_RADIUS ||
              (e.name.toLowerCase().includes("creeper") && e.distance < CREEPER_RADIUS)),
        );
  if (hostile) return { reason: `Hostile ${hostile.name} is too close`, health };
  if (
    health !== undefined &&
    lastHealth !== undefined &&
    health < lastHealth &&
    health <= DAMAGE_HEALTH_THRESHOLD
  ) {
    return { reason: `${DAMAGE_REASON} at health ${health}`, health };
  }
  return undefined;
}

/**
 * Polls while an action runs and aborts it through `abort` on a nearby hostile or damage,
 * so the flee reflex gets planned next instead of the walk finishing under attack.
 */
export function watchThreats(
  body: WatchedBody,
  abort: AbortController,
  onTrip?: (reason: string) => void,
  intervalMs = THREAT_CHECK_INTERVAL_MS,
): ThreatWatch {
  let lastHealth = body.getBot()?.health;
  const state = { tripped: false };
  const timer = setInterval(() => {
    if (state.tripped || abort.signal.aborted) return;
    let threat: ReturnType<typeof detectThreat>;
    try {
      threat = detectThreat(body, lastHealth);
    } catch {
      return;
    }
    if (!threat) {
      lastHealth = body.getBot()?.health ?? lastHealth;
      return;
    }
    state.tripped = true;
    onTrip?.(threat.reason);
    abort.abort();
  }, intervalMs);
  timer.unref?.();
  return {
    stop: () => clearInterval(timer),
    get tripped() {
      return state.tripped;
    },
  };
}
