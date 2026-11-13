// QA Round 10: malformed chest observations (#173 44506b3 validates container views). Before the click: refuse without touching the chest. After the click: honest UNKNOWN receipt with null measurements, never a fabricated count, never prototype pollution.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../../../packages/shared/src/index.js";
import { withdrawItem } from "../../../packages/skills/src/inventory-service.js";
import { installInstantNavigation, offlineBody, skillContext, sleep } from "../../v103/support/offline-body.js";

let restore: () => void; beforeEach(() => { restore = installInstantNavigation(); }); afterEach(() => restore());
const BAD: Array<[string, Array<Record<string, unknown>>]> = [
  ["uppercase/namespace name", [{ name: "minecraft:Cobblestone", count: 4, type: 4 }]],
  ["negative count", [{ name: "cobblestone", count: -1, type: 4 }]], ["fractional count", [{ name: "cobblestone", count: 1.5, type: 4 }]], ["NaN count", [{ name: "cobblestone", count: Number.NaN, type: 4 }]],
  ["unsafe integer sum", [{ name: "cobblestone", count: Number.MAX_SAFE_INTEGER, type: 4 }, { name: "cobblestone", count: 5, type: 4 }]], ["null entry", [null as never]],
];
function run(view: () => Array<Record<string, unknown>>, afterClick: boolean) {
  const body = offlineBody(); const bot = body.fake as any; bot.blocks.set("4,64,4", { name: "chest" }); const clicks: number[] = []; let clicked = false; let stock = 4;
  bot.openContainer = async () => ({ containerItems: () => (clicked === afterClick ? view() : [{ name: "cobblestone", count: stock, type: 4 }]), withdraw: async (_t: number, _m: null, n: number) => { bot._client.write("window_click"); clicks.push(Date.now()); clicked = true; await sleep(5); stock -= n; bot.give("cobblestone", n); }, deposit: async () => undefined, close() {} });
  const bus = new EventBus(); const seen: Array<{ type: string; payload?: unknown }> = []; bus.on((e) => { seen.push({ type: e.type, payload: e.payload }); });
  const ctx = { ...skillContext(body, { timeoutMs: 5_000 }), events: bus } as never; return { bot, clicks, seen, call: () => withdrawItem(ctx, "cobblestone", 2, { x: 4, y: 64, z: 4 }) };
}
describe("before the click: an unreadable chest is refused without touching it", () => {
  for (const [name, view] of BAD) it(name, async () => { const x = run(() => view, false); const r = await x.call(); await sleep(30); expect(r.success).toBe(false); expect(x.clicks).toHaveLength(0); expect(x.seen.filter((e) => e.type === "ItemWithdrawn" || e.type === "SystemIncident")).toEqual([]); expect(({} as Record<string, unknown>).polluted).toBeUndefined(); });
});
describe("after the click: the movement is recorded as UNKNOWN with null measurements", () => {
  for (const [name, view] of BAD) it(name, async () => {
    const x = run(() => view, true); const r = await x.call(); await sleep(30); expect(r.success).toBe(false); expect(x.clicks).toHaveLength(1);
    expect(x.seen.filter((e) => e.type === "ItemWithdrawn")).toHaveLength(0); const rec = x.seen.filter((e) => e.type === "SystemIncident" && (e.payload as Record<string, unknown>).kind === "AbandonedTransferObservation"); expect(rec).toHaveLength(1);
    const p = rec[0]!.payload as Record<string, unknown>; expect(p.measurementStatus).toBe("UNKNOWN"); expect(p.count).toBeNull(); expect(p.containerAfter).toBeNull(); expect(p.contents).toBeNull(); expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
  });
});
describe("a container entry named __proto__ (matches the name pattern; counts are numbers)", () => {
  it("[CHARACTERIZATION] it is stored as an ordinary own key on a null-prototype object: the read succeeds and Object.prototype is not polluted", async () => {
    const x = run(() => [{ name: "__proto__", count: 5, type: 4 }, { name: "cobblestone", count: 4, type: 4 }], false); await x.call(); await sleep(30);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype); expect(Object.keys(Object.prototype)).toEqual([]); expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
