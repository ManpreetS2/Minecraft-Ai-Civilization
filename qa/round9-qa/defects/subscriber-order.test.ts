// QA173R2-L1 (Low), DESIRED behaviour, RED on #173 44506b3 (and earlier): EventBus.emit has no per-listener isolation. In production the manager's persistence listener is registered first (manager.ts:181) so it runs before any later subscriber; with any other order the movement is recorded nowhere.
import { afterEach, beforeEach, expect, it } from "vitest";
import { EventBus } from "../../../packages/shared/src/index.js";
import { withdrawItem } from "../../../packages/skills/src/inventory-service.js";
import { installInstantNavigation, offlineBody, skillContext, sleep } from "../../v103/support/offline-body.js";
import { installSlowChest } from "../../v103/support/slow-world.js";

let restore: () => void; beforeEach(() => { restore = installInstantNavigation(); }); afterEach(() => restore());
it("[DESIRED, red on 44506b3] a throwing subscriber registered BEFORE the recorder must not stop the recorder from seeing the confirmed transfer (otherwise the movement is recorded nowhere and no receipt is retained)", async () => {
    const body = offlineBody(); const bot = body.fake; bot.blocks.set("4,64,4", { name: "chest" }); const chest = installSlowChest(bot, { item: "cobblestone", type: 4, stock: 8, withdrawMs: 5 });
    const bus = new EventBus(); bus.on(() => { throw new Error("early subscriber fault"); }); const recorded: string[] = []; bus.on((e) => { recorded.push(e.type); });
    const ctx = { ...skillContext(body, { timeoutMs: 5_000 }), events: bus } as never; const r = await withdrawItem(ctx, "cobblestone", 2, { x: 4, y: 64, z: 4 }); await sleep(30);
    expect(chest.stock).toBe(6);                 // the transfer physically happened
    expect(r.success).toBe(false);
    expect(recorded.some((t) => t === "ItemWithdrawn" || t === "SystemIncident"), "the physical movement reached no recorder").toBe(true);
  });
