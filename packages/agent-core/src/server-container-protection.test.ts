import { describe, expect, it } from "vitest";
import {
  unavailableServerContainerProtection,
  type ProtectedHandoffRequest,
  type ProtectedHandoffResult,
  type ServerContainerProtection,
} from "./server-container-protection.js";

const request: ProtectedHandoffRequest = {
  dimension: "overworld",
  container: { x: 4, y: 64, z: 7 },
  communityId: "north",
  giverId: "giver",
  recipientId: "recipient",
  giverMembershipRevision: 1,
  recipientMembershipRevision: 1,
};

/** Offline contract example; this double is not server-side enforcement. */
class TestProtection implements ServerContainerProtection {
  running = true;
  current?: () => boolean;
  bound?: ProtectedHandoffRequest;
  revisions = new Map([
    ["giver", 1],
    ["recipient", 1],
  ]);
  members = new Map([
    ["giver", "north"],
    ["recipient", "north"],
  ]);
  async acquireHandoff(
    input: ProtectedHandoffRequest,
    signal?: AbortSignal,
  ): Promise<ProtectedHandoffResult> {
    if (this.current?.()) return { ok: false, reason: "Container is busy" };
    let released = false;
    const binding = { ...input, container: { ...input.container } };
    const active = () =>
      this.running &&
      !released &&
      !signal?.aborted &&
      binding.giverId !== binding.recipientId &&
      this.members.get(binding.giverId) === binding.communityId &&
      this.members.get(binding.recipientId) === binding.communityId &&
      this.revisions.get(binding.giverId) === binding.giverMembershipRevision &&
      this.revisions.get(binding.recipientId) === binding.recipientMembershipRevision;
    if (!active()) return { ok: false, reason: "Access denied" };
    this.current = active;
    this.bound = binding;
    return {
      ok: true,
      lease: {
        isActive: async () => active(),
        release: async () => {
          released = true;
        },
      },
    };
  }
  canOpen(principal: string, input: ProtectedHandoffRequest): boolean {
    const bound = this.bound;
    if (!bound || !this.current?.()) return false;
    return (
      bound.dimension === input.dimension &&
      bound.container.x === input.container.x &&
      bound.container.y === input.container.y &&
      bound.container.z === input.container.z &&
      bound.communityId === input.communityId &&
      bound.giverId === input.giverId &&
      bound.recipientId === input.recipientId &&
      this.members.get(principal) === bound.communityId &&
      [bound.giverId, bound.recipientId].includes(principal)
    );
  }
}

describe("server container protection contract", () => {
  it("fails closed when server enforcement is unavailable", async () => {
    expect(await unavailableServerContainerProtection.acquireHandoff(request)).toEqual({
      ok: false,
      reason: "Server-enforced container protection is unavailable",
    });
  });

  it("checks an explicit two-person lease and rejects another community", async () => {
    const server = new TestProtection();
    server.members.set("rival", "south");
    expect((await server.acquireHandoff({ ...request, recipientId: "rival" })).ok).toBe(false);
    const result = await server.acquireHandoff(request);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(await result.lease.isActive()).toBe(true);
    expect(server.canOpen("giver", request)).toBe(true);
    expect(server.canOpen("recipient", request)).toBe(true);
    expect(server.canOpen("rival", request)).toBe(false);
    expect(
      server.canOpen("recipient", { ...request, container: { ...request.container, x: 5 } }),
    ).toBe(false);
    expect(server.canOpen("rival", { ...request, communityId: "south", giverId: "rival" })).toBe(
      false,
    );
    expect((await server.acquireHandoff({ ...request, recipientId: "rival" })).ok).toBe(false);
    expect((await server.acquireHandoff(request)).ok).toBe(false);
    await result.lease.release();
    expect(await result.lease.isActive()).toBe(false);
    expect(server.canOpen("recipient", request)).toBe(false);
    expect((await server.acquireHandoff(request)).ok).toBe(true);
  });

  it.each(["membership", "shutdown", "cancellation"] as const)(
    "invalidates the lease after %s",
    async (change) => {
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
    },
  );

  it("does not change a lease when the caller later mutates its request", async () => {
    const server = new TestProtection();
    const mutable = { ...request, container: { ...request.container } };
    const result = await server.acquireHandoff(mutable);
    expect(result.ok).toBe(true);
    mutable.container.x = 99;
    expect(server.canOpen("giver", mutable)).toBe(false);
    expect(server.canOpen("giver", request)).toBe(true);
  });
});
