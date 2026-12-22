import { describe, expect, it } from "vitest";
import {
  runLaterSteps,
  type SmokeCitizen,
  type SmokeDeps,
  type StepResult,
} from "./smoke-steps.js";

/** Two pretend citizens and a pretend server console. */
function setup(
  options: {
    fail?: string;
    silent?: RegExp;
    noNightSkip?: boolean;
    noRespawn?: boolean;
    stop?: () => string | undefined;
  } = {},
) {
  let clock = 0;
  let time = 6_000;
  const commands: string[] = [];
  const ran: string[] = [];
  const rows: unknown[] = [];
  const state = new Map(
    ["Atlas", "Bravo"].map((name) => [
      name,
      { food: 20, respawns: 0, inv: {} as Record<string, number> },
    ]),
  );
  let inFlight = 0;
  let mostAtOnce = 0;
  const citizen = (name: string): SmokeCitizen => {
    const own = state.get(name)!;
    return {
      name,
      run: async (label, _goal, task, action): Promise<StepResult> => {
        ran.push(`${name} ${action}`);
        if (options.fail === action) return { success: false, code: "NOPE" };
        if (action === "mineBlock") own.inv.oak_log = (own.inv.oak_log ?? 0) + 1;
        if (action === "obtainItem") {
          inFlight += 1;
          mostAtOnce = Math.max(mostAtOnce, inFlight);
          await Promise.resolve();
          own.inv.wooden_pickaxe = 1;
          inFlight -= 1;
        }
        if (action === "gatherFood") own.inv.beef = 2;
        if (action === "eatFood") own.food += 3;
        return { success: true, data: { label, task } };
      },
      inventory: () => own.inv,
      food: () => own.food,
      timeOfDay: () => time,
      sleeping: () => false,
      sleep: async () => {
        if (options.fail === "sleep") return { success: false, code: "BED_OCCUPIED" };
        if (!options.noNightSkip) time = 0;
        return { success: true };
      },
      respawns: () => own.respawns,
    };
  };
  const deps: SmokeDeps = {
    command: async (line, confirmed) => {
      commands.push(line);
      if (options.silent?.test(line)) return null;
      let reply = "";
      if (line.includes("summon")) reply = "Summoned new Cow";
      if (line.startsWith("effect give")) {
        state.get("Atlas")!.food = 10;
        reply = "Applied effect Hunger to Atlas";
      }
      if (line.startsWith("effect clear")) reply = "Removed every effect from Atlas";
      if (line.startsWith("difficulty")) reply = "The difficulty has been set to Peaceful";
      if (line.includes("setblock")) reply = "Changed the block at 4, 64, -2";
      if (line.startsWith("time set")) {
        time = 13_000;
        reply = "Set the time to 13000";
      }
      if (line.startsWith("kill")) {
        if (!options.noRespawn) state.get("Bravo")!.respawns += 1;
        reply = "Killed Bravo";
      }
      return reply.match(confirmed);
    },
    out: (_kind, data) => rows.push(data),
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    deadline: 45 * 60_000,
    stopReason: options.stop ?? (() => undefined),
  };
  const run = () => runLaterSteps(deps, [citizen("Atlas"), citizen("Bravo")]);
  return { run, commands, ran, rows, mostAtOnce: () => mostAtOnce, deps };
}

const statuses = (outcomes: Array<{ status: string }>) => outcomes.map((o) => o.status);

describe("smoke test 7 later steps", () => {
  it("passes all four and logs each one", async () => {
    const t = setup();
    const outcomes = await t.run();
    expect(statuses(outcomes)).toEqual(["passed", "passed", "passed", "passed"]);
    expect(t.rows).toHaveLength(4);
    expect(t.mostAtOnce()).toBe(2);
    expect(t.commands.filter((c) => c.includes("setblock"))).toHaveLength(4);
    expect(t.commands.every((c) => !c.includes("setblock") || c.includes("at Atlas"))).toBe(true);
    expect(t.commands.at(-1)).toBe("kill Bravo");
  });

  it.each([
    ["obtainItem", 0],
    ["gatherFood", 1],
    ["eatFood", 1],
    ["sleep", 2],
  ])("a failing %s fails only its own step", async (action, index) => {
    const t = setup({ fail: action });
    const expected = ["passed", "passed", "passed", "passed"];
    expected[index] = "failed";
    expect(statuses(await t.run())).toEqual(expected);
  });

  it("fails sleep when the night is not skipped, and death when nobody comes back", async () => {
    const outcomes = await setup({ noNightSkip: true, noRespawn: true }).run();
    expect(statuses(outcomes)).toEqual(["passed", "passed", "failed", "failed"]);
    expect(outcomes[2]!.detail).toMatch(/not skipped/);
    expect(outcomes[3]!.detail).toMatch(/did not respawn/);
  });

  it("fails a step whose console command is not confirmed, without going on with it", async () => {
    const t = setup({ silent: /summon/ });
    const outcomes = await t.run();
    expect(outcomes[1]!.status).toBe("failed");
    expect(t.ran).not.toContain("Atlas gatherFood");
  });

  it("reaches nothing after a reason to stop", async () => {
    const t = setup({ stop: () => "unexpected death of citizen_atlas" });
    expect(statuses(await t.run())).toEqual(Array(4).fill("not_reached"));
    expect(t.commands).toEqual([]);
  });

  it("starts no step after the time limit", async () => {
    const t = setup();
    await t.deps.wait(46 * 60_000);
    expect(statuses(await t.run())).toEqual(Array(4).fill("not_reached"));
  });
});
