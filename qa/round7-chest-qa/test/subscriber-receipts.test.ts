import { expect, it } from "vitest";
import { homeRig } from "../../v103/support/home.js";
import { installInstantNavigation } from "../../v103/support/offline-body.js";
for (const direction of ["deposit", "withdraw"] as const) it(`${direction}: a subscriber failure cannot produce success plus a duplicate pending receipt`, async () => {
  const restore=installInstantNavigation();
  try {
    const h=homeRig({purpose:"personal",item:"bread",type:7,chestStock:direction === "withdraw" ? 4 : 0,carry:direction === "deposit" ? 4 : 0,windowMs:1});
    const eventType=direction === "deposit" ? "ItemDeposited" : "ItemWithdrawn";
    h.bus.on(event=>{if(event.type === eventType) throw new Error("subscriber failed after physical receipt");});
    const result=await h.run(direction === "deposit" ? "deposit_personal" : "withdraw_personal",direction === "deposit" ? "depositItems" : "withdrawItems",10000);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.retryable).toBe(false);
    expect(h.seen.filter(e=>e.type === eventType)).toHaveLength(1);
    expect(h.seen.filter(e=>e.type === "SystemIncident" && (e.payload as Record<string,unknown>).kind === "AbandonedTransferObservation")).toHaveLength(0);
    expect(h.seen.filter(e=>e.type === "ActionCompleted")).toHaveLength(0);
  } finally { restore(); }
});

// Confirmed movement belongs to the physical receipt; cancellation belongs to logical action ownership (QA172-L1).
// See #186: no rollback, no late ActionCompleted, and original QA78 clauses stay archived unchanged.
