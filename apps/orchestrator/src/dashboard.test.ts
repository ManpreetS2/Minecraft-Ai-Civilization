import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { workspaceRoot } from "@civ/shared";

describe("dashboard", () => {
  it("shows each citizen's inventory, escaped", () => {
    const html = readFileSync(resolve(workspaceRoot(), "apps/dashboard/public/index.html"), "utf8");
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
    const elements = new Map<string, { innerHTML: string; textContent: string }>();
    const context = {
      document: {
        getElementById: (id: string) => {
          if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
          return elements.get(id)!;
        },
      },
      fetch: () => new Promise(() => undefined),
      setInterval: () => 0,
      location: { host: "x" },
      WebSocket: class {},
    };
    const render = runInNewContext(`${script}\nrender`, context) as (snap: unknown) => void;
    render({
      updatedAt: "2026-12-22T10:00:00.000Z",
      citizens: [
        { id: "a", name: "Ada", connected: true, inventory: [{ name: "oak_log<", count: 3 }] },
        { id: "b", name: "Bo", connected: false, inventory: [] },
      ],
    });
    const rows = elements.get("citizens")!.innerHTML;
    expect(html).toContain("<th>Inventory</th>");
    expect(rows).toContain("oak_log&lt; x3");
    // A body that is not connected has no readable inventory: unknown, not empty.
    expect(rows).toContain("unknown");
  });
});
