import { afterEach, describe, expect, it, vi } from "vitest";
import { createNavigationBackend, setNavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture } from "./testing/mineflayer-craft-fixture.js";
import { craftItem } from "./inventory.js";

afterEach(() => {
  setNavigationBackend(createNavigationBackend("pathfinder"));
  vi.restoreAllMocks();
});

describe("craft diagnostics (#120)", () => {
  it("logs counts at each sync point and the log-used-up inventory", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const fx = createMineflayerCraftFixture({
      inventory: [{ name: "oak_log", count: 1 }],
      lateResultMs: 60_000,
    });
    setNavigationBackend(fx.nav);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(false);
    const craft = lines.find((l) => l.startsWith("[diag craft] "));
    expect(craft).toContain("item=oak_planks");
    expect(craft).toContain("requested=1");
    expect(craft).toContain("before=0");
    expect(craft).toMatch(/t600=0 sync=\S+ t2s=0/);
    expect(craft).toContain("ingredients=[oak_log:");
    expect(lines.some((l) => l.startsWith("[diag craft logs-used-up] "))).toBe(true);
  }, 30_000);

  it("logs on success without changing the result", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const fx = createMineflayerCraftFixture({ inventory: [{ name: "oak_log", count: 1 }] });
    setNavigationBackend(fx.nav);
    const result = await craftItem(fx.ctx, "oak_planks", 1);
    expect(result.success).toBe(true);
    expect(lines.filter((l) => l.startsWith("[diag craft] "))).toHaveLength(1);
  });
});
