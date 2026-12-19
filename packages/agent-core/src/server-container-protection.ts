import type { Vec3 } from "@civ/shared";

/** A request to a trusted server-side policy authority; identifiers are not proof of identity. */
export type ProtectedHandoffRequest = Readonly<{
  dimension: string;
  container: Vec3;
  communityId: string;
  giverId: string;
  recipientId: string;
  giverMembershipRevision: number;
  recipientMembershipRevision: number;
}>;

/**
 * An exclusive server-enforced lease. A provider must keep the container protected against
 * unauthorized interaction, destruction and mechanical movement throughout its lifetime. `isActive` must
 * fail closed after revocation, expiry, loss of policy authority or server shutdown.
 */
export interface ProtectedHandoffLease {
  isActive(): Promise<boolean>;
  release(): Promise<void>;
}

export type ProtectedHandoffResult =
  { ok: true; lease: ProtectedHandoffLease } | { ok: false; reason: string };

/** Provider-neutral contract only; implementations must authenticate principals server-side. */
export interface ServerContainerProtection {
  acquireHandoff(
    request: ProtectedHandoffRequest,
    signal?: AbortSignal,
  ): Promise<ProtectedHandoffResult>;
}

/** The default cannot authorize a handoff; no server enforcement is configured. */
export const unavailableServerContainerProtection: ServerContainerProtection = {
  async acquireHandoff() {
    return { ok: false, reason: "Server-enforced container protection is unavailable" };
  },
};
