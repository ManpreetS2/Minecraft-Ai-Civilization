import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { observeContainerCounts } from "../../../packages/skills/src/inventory-service.js";
import {
  installInstantNavigation,
  offlineBody,
  skillContext,
  sleep,
} from "./support/offline-body.js";

/**
 * Evidence for the 12th inventory-service mutating call site:
 * `observeContainerCounts` -> `openContainer`, added in 721dac8.
 * It must open a nearby window for a read-only snapshot without deposit/withdraw,
 * and cancel/timeout/abandon must not allow late inventory mutation.
 */
let restoreNavigation: () => void;
beforeEach(() => {
  restoreNavigation = installInstantNavigation();
});
afterEach(() => restoreNavigation());

const MUTATION_PATTERN =
  /\.(dig|placeBlock|activateBlock|activateEntity|activateItem|deactivateItem|useOn|consume|craft|equip|unequip|toss|tossStack|openContainer|openChest|openFurnace|openBlock|clickWindow|putSelectedItemRange|moveSlotItem|transfer|deposit|withdraw|putInput|putFuel|takeInput|takeFuel|takeOutput|attack|sleep|wake|fish|setQuickBarSlot|respawn|chat|whisper|collectBlock|goto|setGoal|stopDigging|setControlState)\(/;

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function inventoryServiceSites(): Array<{ line: number; text: string }> {
  const source = readFileSync(join(repoRoot, "packages/skills/src/inventory-service.ts"), "utf8");
  const sites: Array<{ line: number; text: string }> = [];
  for (const [index, line] of source.split("\n").entries()) {
    const t = line.trim();
    if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) continue;
    if (MUTATION_PATTERN.test(line)) sites.push({ line: index + 1, text: t });
  }
  return sites;
}

describe("12th inventory-service site: observeContainerCounts", () => {
  it("scanner finds exactly twelve mutating call sites; the twelfth is observeContainerCounts openContainer", () => {
    const sites = inventoryServiceSites();
    expect(sites).toHaveLength(12);
    const twelfth = sites[11]!;
    expect(twelfth.text).toContain("openContainer");
    const source = readFileSync(join(repoRoot, "packages/skills/src/inventory-service.ts"), "utf8");
    const observe = source.slice(source.indexOf("export async function observeContainerCounts"));
    expect(observe).toContain("openWindowBounded");
    expect(observe).toContain("ctx.bot.openContainer");
    expect(observe).not.toMatch(/\.deposit\(/);
    expect(observe).not.toMatch(/\.withdraw\(/);
    expect(observe).toMatch(/ctx\.signal\?\.aborted/);
    expect(observe).toMatch(/isActionCurrent/);
    console.info(
      `INVENTORY_SERVICE_SITES ${JSON.stringify(sites.map((s) => `${s.line}:${s.text.slice(0, 80)}`))}`,
    );
  });

  it("successful nearby observation reads counts without deposit/withdraw or inventory change", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 7);
    bot.give("bread", 2);
    const before = bot.count("bread");
    const result = await observeContainerCounts(skillContext(body), { x: 1, y: 64, z: 1 });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.contents).toEqual({ cobblestone: 7 });
    expect(bot.count("bread")).toBe(before);
    expect(bot.chest.get("cobblestone")).toBe(7);
    expect(bot.mutations.some((m) => m.kind.startsWith("chest.deposit") || m.kind.startsWith("chest.withdraw"))).toBe(
      false,
    );
  });

  it("pre-aborted signal never opens a container and leaves inventories unchanged", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 3);
    bot.give("bread", 1);
    const abort = new AbortController();
    abort.abort();
    const result = await observeContainerCounts(skillContext(body, { signal: abort.signal }), {
      x: 1,
      y: 64,
      z: 1,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("CANCELLED");
    expect(bot.mutations).toEqual([]);
    expect(bot.count("bread")).toBe(1);
    expect(bot.chest.get("cobblestone")).toBe(3);
  });

  it("cancel while the window is opening closes the late window and never deposits or withdraws", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.windowDelayMs = 200;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 5);
    bot.give("bread", 4);
    let closes = 0;
    const original = bot.openContainer.bind(bot);
    bot.openContainer = async () => {
      const window = (await original()) as {
        close: () => void;
        deposit: (...args: unknown[]) => Promise<void>;
        withdraw: (...args: unknown[]) => Promise<void>;
        containerItems: () => Array<{ name: string; count: number; type: number }>;
      };
      return {
        ...window,
        close: () => {
          closes += 1;
          window.close();
        },
      };
    };
    const abort = new AbortController();
    const pending = observeContainerCounts(skillContext(body, { signal: abort.signal, timeoutMs: 2_000 }), {
      x: 1,
      y: 64,
      z: 1,
    });
    await sleep(40);
    const abortedAt = Date.now();
    abort.abort();
    const result = await pending;
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("CANCELLED");
    // openWindowBounded closes the late window when the delayed open resolves after abort.
    await sleep(250);
    expect(closes).toBeGreaterThanOrEqual(1);
    expect(bot.mutationsAfter(abortedAt).filter((m) => m.kind.startsWith("chest."))).toEqual([]);
    expect(bot.count("bread")).toBe(4);
    expect(bot.chest.get("cobblestone")).toBe(5);
  });

  it("timeout while opening never returns a usable window or mutates inventory", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.windowDelayMs = 300;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 2);
    bot.give("bread", 1);
    const result = await observeContainerCounts(skillContext(body, { timeoutMs: 50 }), {
      x: 1,
      y: 64,
      z: 1,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(["TIMEOUT", "VERIFY_FAILED", "CANCELLED"]).toContain(result.code);
    expect(bot.mutations.some((m) => m.kind.startsWith("chest.deposit") || m.kind.startsWith("chest.withdraw"))).toBe(
      false,
    );
    expect(bot.count("bread")).toBe(1);
    expect(bot.chest.get("cobblestone")).toBe(2);
  });

  it("abandoned action (isActionCurrent false) refuses observation without opening", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 9);
    bot.give("bread", 1);
    const ctx = skillContext(body);
    ctx.isActionCurrent = () => false;
    const result = await observeContainerCounts(ctx, { x: 1, y: 64, z: 1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("CANCELLED");
    expect(bot.mutations).toEqual([]);
    expect(bot.count("bread")).toBe(1);
    expect(bot.chest.get("cobblestone")).toBe(9);
  });

  it("disconnect during open leaves both citizen inventories unchanged and issues no transfer", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.blocks.set("1,64,1", { name: "chest" });
    bot.chest.set("cobblestone", 4);
    bot.give("bread", 2);
    bot.openContainer = async () => {
      throw new Error("disconnect");
    };
    const result = await observeContainerCounts(skillContext(body), { x: 1, y: 64, z: 1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("VERIFY_FAILED");
    expect(bot.count("bread")).toBe(2);
    expect(bot.chest.get("cobblestone")).toBe(4);
  });

  it("cross-citizen isolation: observing with citizen A does not touch citizen B inventory", async () => {
    const a = offlineBody("Atlas", "citizen_atlas");
    const b = offlineBody("Claude_A", "citizen_claude");
    a.fake.blocks.set("1,64,1", { name: "chest" });
    a.fake.chest.set("cobblestone", 6);
    a.fake.give("bread", 3);
    b.fake.give("bread", 8);
    b.fake.give("cobblestone", 11);
    const beforeB = { bread: b.fake.count("bread"), cobblestone: b.fake.count("cobblestone") };
    const result = await observeContainerCounts(skillContext(a), { x: 1, y: 64, z: 1 });
    expect(result.success).toBe(true);
    expect(b.fake.count("bread")).toBe(beforeB.bread);
    expect(b.fake.count("cobblestone")).toBe(beforeB.cobblestone);
    expect(b.fake.mutations).toEqual([]);
    expect(a.fake.count("bread")).toBe(3);
  });

  it("far containers are refused without opening (no remote mutation path)", async () => {
    const body = offlineBody();
    const bot = body.fake;
    bot.blocks.set("40,64,40", { name: "chest" });
    bot.chest.set("cobblestone", 1);
    const result = await observeContainerCounts(skillContext(body), { x: 40, y: 64, z: 40 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("CANCELLED");
    expect(bot.mutations).toEqual([]);
  });
});
