import { describe, expect, it } from "vitest";
import { unavailableServerContainerProtection, type ProtectedHandoffRequest, type ProtectedHandoffResult, type ServerContainerProtection } from "./server-container-protection.js";

const request: ProtectedHandoffRequest = {
  dimension: "overworld", container: { x: 4, y: 64, z: 7 }, communityId: "north",
  giverId: "giver", recipientId: "recipient", giverMembershipRevision: 1, recipientMembershipRevision: 1,
};

/** Offline contract example; this double is not server-side enforcement. */
class TestProtection implements ServerContainerProtection {
  running = true;
  current?: () => boolean;
  revisions = new Map([["giver", 1], ["recipient", 1]]);
  members = new Map([["giver", "north"], ["recipient", "north"]]);
  async acquireHandoff(input: ProtectedHandoffRequest, signal?: AbortSignal): Promise<ProtectedHandoffResult> {
    let released = false;
    const active = () => this.running && !released && !signal?.aborted && input.giverId !== input.recipientId &&
      this.members.get(input.giverId) === input.communityId && this.members.get(input.recipientId) === input.communityId &&
      this.revisions.get(input.giverId) === input.giverMembershipRevision && this.revisions.get(input.recipientId) === input.recipientMembershipRevision;
    if (!active()) return { ok: false, reason: "Access denied" };
    this.current = active;
    return { ok: true, lease: { isActive: async () => active(), release: async () => { released = true; } } };
  }
  canOpen(principal: string, input: ProtectedHandoffRequest): boolean {
    return Boolean(this.current?.()) && this.members.get(principal) === input.communityId && [input.giverId, input.recipientId].includes(principal);
  }
}

describe("server container protection contract", () => {
  it("fails closed when server enforcement is unavailable", async () => {
    expect(await unavailableServerContainerProtection.acquireHandoff(request)).toEqual({ ok: false, reason: "Server-enforced container protection is unavailable" });
  });

  it("models an explicit two-person lease and rejects another community", async () => {
    const server = new TestProtection();
    server.members.set("rival", "south");
    const result = await server.acquireHandoff(request);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(await result.lease.isActive()).toBe(true);
    expect(server.canOpen("giver", request)).toBe(true);
    expect(server.canOpen("recipient", request)).toBe(true);
    expect(server.canOpen("rival", request)).toBe(false);
    expect((await server.acquireHandoff({ ...request, recipientId: "rival" })).ok).toBe(false);
    await result.lease.release();
    expect(await result.lease.isActive()).toBe(false);
    expect(server.canOpen("recipient", request)).toBe(false);
  });

  it.each(["membership", "shutdown", "cancellation"] as const)("invalidates the lease after %s", async (change) => {
    const server = new TestProtection();
    const abort = new AbortController();
    const result = await server.acquireHandoff(request, abort.signal);
    if (!result.ok) throw new Error(result.reason);
    if (change === "membership") server.revisions.set("recipient", 2);
    else if (change === "shutdown") server.running = false;
    else abort.abort();
    expect(await result.lease.isActive()).toBe(false);
    expect(server.canOpen("giver", request)).toBe(false);
    expect((await server.acquireHandoff(request, abort.signal)).ok).toBe(false);
  });
});
