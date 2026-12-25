import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { AgentManager } from "@civ/agent-core";
import { EventBus, workspaceRoot } from "@civ/shared";
import { startDashboardServer } from "./http-server.js";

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

  it("names the port, and what to do, when another program already uses it", async () => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const { port } = other.address() as AddressInfo;
    const manager = { events: new EventBus() } as unknown as AgentManager;
    await expect(startDashboardServer(manager, "127.0.0.1", port)).rejects.toThrow(
      `Dashboard port ${port} is already in use`,
    );
    await new Promise((done) => other.close(done));
  });
});
