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
    /** How many times the two lie down too far apart for the night to pass. */
    apart?: number;
    /** A hostile mob comes near once it can: it is only seen, or it also hurts the citizen. */
    visitor?: "seen" | "bites";
    noRespawn?: boolean;
    stop?: () => string | undefined;
    frozen?: string;
    diesDuring?: string;
    /** The zombie is never hit, or the server still sees it afterwards. */
    zombie?: "unhit" | "still there";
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
      { food: 20, health: 20, respawns: 0, inv: {} as Record<string, number> },
    ]),
  );
  let inFlight = 0;
  const died: string[] = [];
  const x = new Map([
    ["Atlas", 0],
    ["Bravo", 5],
  ]);
  let mostAtOnce = 0;
  let nights = 0;
  let hunger = false;
  let difficulty = "easy";
  const fights: string[] = [];
  const eatenAt: string[] = [];
  const citizen = (name: string): SmokeCitizen => {
    const own = state.get(name)!;
    return {
      name,
      run: async (label, goal, item): Promise<StepResult> => {
        ran.push(`${name} ${goal}`);
        if (options.diesDuring === goal) {
          died.push(`${name} (zombie)`);
          own.respawns += 1;
          return { success: false, code: "NOT_CONNECTED" };
        }
        if (goal === "explore" && options.frozen !== name) x.set(name, x.get(name)! + 8);
        if (options.fail === goal) return { success: false, code: "NOPE" };
        if (goal === "gather_wood") own.inv.oak_log = (own.inv.oak_log ?? 0) + 1;
        if (goal === "craft_tools") {
          inFlight += 1;
          mostAtOnce = Math.max(mostAtOnce, inFlight);
          await Promise.resolve();
          own.inv[item!] = 1;
          inFlight -= 1;
        }
        if (goal === "gather_food") own.inv.beef = 2;
        if (goal === "eat") {
          if (own.food >= 20) return { success: false, code: "NOT_HUNGRY" };
          eatenAt.push(difficulty);
          own.food = Math.min(20, own.food + 3);
          if (options.visitor === "bites") own.health -= 3;
        }
        if (goal === "sleep") {
          // As in the demo: only a bed of its own.
          if (!own.inv.red_bed) return { success: false, code: "BED_MISSING" };
          if (name === "Bravo" && !options.noNightSkip && ++nights > (options.apart ?? 0)) time = 0;
        }
        if (goal === "defend") {
          fights.push(difficulty);
          own.health -= 5;
          return { success: true, data: { hits: options.zombie === "unhit" ? 0 : 6 } };
        }
        return { success: true, data: { label } };
      },
      inventory: () => own.inv,
      food: () => own.food,
      health: () => own.health,
      hostiles: () => (options.visitor && difficulty !== "peaceful" ? ["skeleton"] : []),
      timeOfDay: () => time,
      sleeping: () => false,
      respawns: () => own.respawns,
    };
  };
  const deps: SmokeDeps = {
    command: async (line, confirmed) => {
      commands.push(line);
      if (options.silent?.test(line)) return null;
      let reply = "";
      if (line.includes("summon"))
        reply = `Summoned new ${line.includes("zombie") ? "Zombie" : "Cow"}`;
      if (line.includes("instant_health")) reply = "Applied effect Instant Health to Atlas";
      if (line.includes("minecraft:hunger")) {
        hunger = true;
        reply = "Applied effect Hunger to Atlas";
      }
      if (line.startsWith("effect clear")) hunger = false;
      if (line.startsWith("effect clear")) reply = "Removed every effect from Atlas";
      if (line.startsWith("difficulty")) {
        difficulty = line.split(" ")[1]!;
        reply = `The difficulty has been set to ${difficulty === "easy" ? "Easy" : "Peaceful"}`;
      }
      const given = /^give (\w+) minecraft:(\w+) 1$/.exec(line);
      if (given) {
        state.get(given[1]!)!.inv[given[2]!] = 1;
        reply = `Gave 1 [${given[2]}] to ${given[1]}`;
      }
      if (line.startsWith("execute if entity"))
        reply = options.zombie === "still there" ? "Test passed, count: 1" : "Test failed";
      if (line.startsWith("time set day")) reply = "Set the time to 1000";
      if (line === "time set 13000") {
        time = 13_000;
        reply = "Set the time to 13000";
      }
      if (line.includes(" fill ")) reply = "Successfully filled 25 block(s)";
      if (line.includes(" tp ")) reply = "Teleported Atlas to 1.5, 64.0, 1.5";
      const asked = /^data get entity (\w+) Pos$/.exec(line)?.[1];
      if (asked)
        reply = `${asked} has the following entity data: [${x.get(asked)}.5d, 64.0d, 0.5d]`;
      if (line.startsWith("kill")) {
        if (!options.noRespawn) state.get("Bravo")!.respawns += 1;
        reply = "Killed Bravo";
      }
      return reply.match(confirmed);
    },
    out: (_kind, data) => rows.push(data),
    wait: async (ms) => {
      clock += ms;
      // As a server: peaceful feeds and heals, and hunger does nothing on it.
      for (const [name, own] of state)
        if (difficulty === "peaceful") {
          own.food = Math.min(20, own.food + Math.floor(ms / 500));
          own.health = Math.min(20, own.health + Math.floor(ms / 1_000));
        } else if (hunger && name === "Atlas") {
          own.food = Math.max(0, own.food - Math.round((ms / 1_000) * 1.6));
        }
    },
    now: () => clock,
    deadline: 45 * 60_000,
    stopReason: options.stop ?? (() => undefined),
    unplannedDeaths: () => died,
    expectDeath: () => undefined,
  };
  const run = () => runLaterSteps(deps, [citizen("Atlas"), citizen("Bravo")]);
  return {
    run,
    commands,
    ran,
    rows,
    fights,
    eatenAt,
    died,
    mostAtOnce: () => mostAtOnce,
    difficulty: () => difficulty,
    deps,
  };
}

const statuses = (outcomes: Array<{ status: string }>) => outcomes.map((o) => o.status);

const ALL = Array<string>(5).fill("passed");
const except = (...failed: number[]) =>
  ALL.map((status, i) => (failed.includes(i) ? "failed" : status));

describe("smoke test 7 later steps", () => {
  it("passes all five and logs each one", async () => {
    const t = setup();
    const outcomes = await t.run();
    expect(statuses(outcomes)).toEqual(ALL);
    expect(t.rows).toHaveLength(5);
    expect(t.mostAtOnce()).toBe(2);
    // Each holds a bed of its own to put down, and none is placed for them.
    expect(t.commands.filter((c) => /^give \w+ minecraft:red_bed/.test(c))).toHaveLength(2);
    expect(t.commands.some((c) => c.includes("setblock"))).toBe(false);
    // Both are moved under the roof before night falls, so they lie down together.
    const night = t.commands.indexOf("time set 13000");
    expect(t.commands.slice(0, night).filter((c) => c.includes(" tp "))).toHaveLength(2);
    expect(t.commands).toContain("kill Bravo");
  });

  it.each([
    ["craft_tools", 0],
    ["gather_food", 1],
    ["eat", 1],
    ["sleep", 2],
    ["defend", 3],
  ])("a failing %s fails only its own step", async (goal, index) => {
    expect(statuses(await setup({ fail: goal }).run())).toEqual(except(index));
  });

  it("fails sleep when the night is not skipped, and death when nobody comes back", async () => {
    const outcomes = await setup({ noNightSkip: true, noRespawn: true }).run();
    expect(statuses(outcomes)).toEqual(except(2, 4));
    expect(outcomes[2]!.detail).toMatch(/not skipped/);
    expect(outcomes[4]!.detail).toMatch(/did not respawn/);
  });

  it("makes the citizen hungry and lets it eat at easy, where peaceful cannot fill it", async () => {
    const t = setup();
    expect(statuses(await t.run())).toEqual(ALL);
    expect(t.eatenAt).toEqual(["easy"]);
    const easy = t.commands.indexOf("difficulty easy");
    const hungry = t.commands.findIndex((c) => c.includes("minecraft:hunger"));
    expect(hungry).toBe(easy + 1);
    // Peaceful again before the next step.
    expect(t.commands.indexOf("difficulty peaceful", hungry)).toBeLessThan(
      t.commands.indexOf("time set 13000"),
    );
  });

  it("reports a mob that came near during the meal, and fails the meal when it did harm", async () => {
    const seen = await setup({ visitor: "seen" }).run();
    expect(seen[1]).toMatchObject({ status: "passed" });
    expect(seen[1]!.detail).toMatch(/hostile mobs near: skeleton/);
    const bitten = await setup({ visitor: "bites" }).run();
    expect(bitten[1]).toMatchObject({ status: "failed" });
    expect(bitten[1]!.detail).toMatch(/Atlas was hurt .*skeleton/);
  });

  it("lets both lie down again when they were too far apart, at most three times", async () => {
    const twice = setup({ apart: 2 });
    expect(statuses(await twice.run())).toEqual(ALL);
    expect(twice.ran.filter((r) => r === "Bravo sleep")).toHaveLength(3);
    expect(twice.ran.filter((r) => r === "Atlas sleep")).toHaveLength(3);
    const never = setup({ apart: 3 });
    const outcomes = await never.run();
    expect(statuses(outcomes)).toEqual(except(2));
    expect(outcomes[2]!.detail).toMatch(/not skipped .*3 tries/);
    expect(never.ran.filter((r) => r === "Bravo sleep")).toHaveLength(3);
  });

  it("fails a step whose console command is not confirmed, without going on with it", async () => {
    const t = setup({ silent: /summon minecraft:cow/ });
    const outcomes = await t.run();
    expect(outcomes[1]!.status).toBe("failed");
    expect(t.ran).not.toContain("Atlas gather_food");
  });

  it("does not pass the last step for a body the server never sees move", async () => {
    const outcomes = await setup({ frozen: "Atlas" }).run();
    expect(outcomes[4]).toMatchObject({ status: "failed" });
    expect(outcomes[4]!.detail).toMatch(/no movement from Atlas/);
  });

  it("does not pass a step in which a citizen died", async () => {
    const outcomes = await setup({ diesDuring: "gather_food" }).run();
    expect(statuses(outcomes)).toEqual(except(1));
    expect(outcomes[1]!.detail).toMatch(/a citizen died: Atlas \(zombie\)/);
  });

  it("fights one zombie at easy, then goes back to peaceful", async () => {
    const t = setup();
    const outcomes = await t.run();
    expect(outcomes[3]).toMatchObject({ step: "6 combat", status: "passed" });
    expect(outcomes[3]!.detail).toMatch(/6 swings \(health 20 to 15\)/);
    expect(t.fights).toEqual(["easy"]);
    expect(t.commands.filter((c) => c.includes("summon minecraft:zombie"))).toHaveLength(1);
    const easy = t.commands.indexOf("difficulty easy");
    expect(t.commands.indexOf("difficulty peaceful", easy)).toBeGreaterThan(easy);
  });

  it("reports a death in the fight as a failure, and does not send the citizen back in", async () => {
    const t = setup({ diesDuring: "defend" });
    const outcomes = await t.run();
    expect(statuses(outcomes)).toEqual(except(3));
    expect(outcomes[3]!.detail).toMatch(/a citizen died: Atlas \(zombie\)/);
    expect(t.ran.filter((r) => r === "Atlas defend")).toHaveLength(1);
    expect(t.difficulty()).toBe("peaceful");
  });

  it.each([
    [{ fail: "defend" }, /did not win the fight \(NOPE\)/],
    [{ zombie: "unhit" as const }, /without being hit/],
    [{ zombie: "still there" as const }, /not confirmed: execute if entity/],
    [{ silent: /summon minecraft:zombie/ }, /not confirmed: .*zombie/],
  ])("fails the fight for %o, and still goes back to peaceful", async (options, reason) => {
    const t = setup(options);
    const outcomes = await t.run();
    expect(statuses(outcomes)).toEqual(except(3));
    expect(outcomes[3]!.detail).toMatch(reason);
    expect(t.difficulty()).toBe("peaceful");
  });

  it("counts a death between two steps against the next one", async () => {
    const t = setup();
    const out = t.deps.out;
    t.deps.out = (kind, data) => {
      out(kind, data);
      if ((data as { step: string }).step === "3 craft side by side") t.died.push("Bravo (fall)");
    };
    const outcomes = await t.run();
    expect(statuses(outcomes)).toEqual(except(1));
    expect(outcomes[1]!.detail).toMatch(/Bravo \(fall\)/);
  });

  it("reaches nothing after a reason to stop", async () => {
    const t = setup({ stop: () => "unexpected death of citizen_atlas" });
    expect(statuses(await t.run())).toEqual(Array(5).fill("not_reached"));
    expect(t.commands).toEqual([]);
  });

  it("starts no step after the time limit", async () => {
    const t = setup();
    await t.deps.wait(46 * 60_000);
    expect(statuses(await t.run())).toEqual(Array(5).fill("not_reached"));
  });
});
