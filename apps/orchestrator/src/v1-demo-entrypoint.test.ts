import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "v1-demo-entrypoint.ts");

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", entry, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, SIM_CITIZEN_COUNT: undefined, FORCE_COLOR: "0", ...env },
      timeout: 30_000,
    },
  );
}

describe("v1-demo-entrypoint CLI", () => {
  it("prints offline one_v_one composition", () => {
    const result = run(["--mode", "one_v_one", "--execution", "offline_simulation"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/one_v_one/);
    expect(result.stdout).toMatch(/Citizen count: 2/);
    expect(result.stdout).toMatch(/offline simulation/i);
    expect(result.stdout).toMatch(/GPT_A/);
    expect(result.stdout).toMatch(/Claude_A/);
  }, 30_000);

  it.each([["one_citizen", 1], ["one_v_one", 2], ["two_v_two", 4]] as const)(
    "runs %s through the manager with %i observed citizen receipts",
    (mode, count) => {
      const result = run(["--mode", mode]);
      expect(result.status, result.stderr).toBe(0);
      const receipt = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
      expect(receipt).toMatchObject({
        environment: "offline_simulated", physicalMinecraft: "NOT_PROVEN", actualPaidRequests: 0, mode,
      });
      expect(receipt.citizens).toHaveLength(count);
      expect(new Set(receipt.citizens.map((citizen: { citizenId: string }) => citizen.citizenId)).size).toBe(count);
      for (const citizen of receipt.citizens) {
        expect(citizen.initial.inventoryCount).toBe(0);
        expect(citizen.hunger).toBeGreaterThan(citizen.initial.hunger);
        expect(citizen.berryPickupEvents).toBeGreaterThan(0);
        expect(citizen.scriptedRequests).toBeGreaterThan(0);
      }
    },
    30_000,
  );

  it("rejects an explicit five-citizen environment count", () => {
    const result = run(["--mode", "one_citizen"], { SIM_CITIZEN_COUNT: "5" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SIM_CITIZEN_COUNT=5");
  });

  it("prints two_v_two and keeps launch guard when future_live_trial is selected", () => {
    const result = run(["--mode", "two_v_two", "--execution", "future_live_trial"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Citizen count: 4/);
    expect(result.stdout).toMatch(/Launch guard intact/);
    expect(result.stdout).toMatch(/filesystem containment/i);
  });

  it("refuses --live override", () => {
    const result = run(["--mode", "one_citizen", "--live"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toMatch(/ALLOW_LIVE_LAUNCH|launch-guard|refused/i);
  });

  it("refuses missing mode", () => {
    const result = run([]);
    expect(result.status).toBe(2);
  });
});
