/**
 * Steps 3 to 7 of `docs/SMOKE-7-PLAN.md`: crafting side by side, food, sleep, one zombie, and one death with a respawn.
 * The smoke fixture supplies the real server and citizens; everything here can be tested without them.
 */

export type StepResult = {
  success: boolean;
  code?: string;
  data?: unknown;
};

export type SmokeCitizen = {
  /** Server user name. */
  name: string;
  /** Do what the demo does when this citizen's model chooses `goal`, optionally naming an item. */
  run(label: string, goal: string, item?: string): Promise<StepResult>;
  inventory(): Record<string, number>;
  food(): number;
  health(): number;
  /** Names of the hostile mobs near this citizen now. */
  hostiles(): string[];
  timeOfDay(): number;
  sleeping(): boolean;
  /** How many times this citizen has respawned so far. */
  respawns(): number;
};

export type SmokeDeps = {
  /** Send one server console command; the match of its confirmation, or null. */
  command(line: string, confirmed: RegExp): Promise<RegExpMatchArray | null>;
  out(kind: string, data: unknown): void;
  wait(ms: number): Promise<void>;
  now(): number;
  /** No step starts after this time. */
  deadline: number;
  /** A reason to stop the whole run, such as a second death or a lost body. */
  stopReason(): string | undefined;
  /** Every death so far that no step asked for, as "who (cause)". */
  unplannedDeaths(): string[];
  /** The next death of this citizen is part of the test. */
  expectDeath(name: string): void;
};

export type StepOutcome = {
  step: string;
  status: "passed" | "failed" | "not_reached";
  detail: string;
};

const LOG_TRIES = 4;
const FOOD_TRIES = 3;
const DEFEND_TRIES = 3;
const SLEEP_TRIES = 3;
/** No new attempt to sleep starts after this long. */
const SLEEP_BUDGET_MS = 120_000;

const count = (citizen: SmokeCitizen, match: RegExp) =>
  Object.entries(citizen.inventory())
    .filter(([name]) => match.test(name))
    .reduce((sum, [, n]) => sum + n, 0);

async function must(deps: SmokeDeps, line: string, confirmed: RegExp): Promise<RegExpMatchArray> {
  const match = await deps.command(line, confirmed);
  if (!match) throw new Error(`console command not confirmed: ${line}`);
  return match;
}

async function until(deps: SmokeDeps, ms: number, done: () => boolean): Promise<boolean> {
  const end = deps.now() + ms;
  while (!done() && deps.now() < end) await deps.wait(1_000);
  return done();
}

/** Daylight and no hostile mobs, so a night or a mob cannot waste the later steps. */
async function calm(deps: SmokeDeps): Promise<void> {
  await must(deps, "time set day", /Set the time to/i);
  await must(
    deps,
    "difficulty peaceful",
    /difficulty has been set to Peaceful|already set to Peaceful/i,
  );
}

async function craftSideBySide(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<string> {
  for (const citizen of citizens) {
    for (let i = 0; i < LOG_TRIES && count(citizen, /_log$/) < 3; i++) {
      await citizen.run(`wood ${citizen.name}#${i + 1}`, "gather_wood");
    }
  }
  const results = await Promise.all(
    citizens.map((citizen) =>
      citizen.run(`craft ${citizen.name}`, "craft_tools", "wooden_pickaxe"),
    ),
  );
  const missing = citizens.filter(
    (citizen, i) => !results[i]?.success || count(citizen, /^wooden_pickaxe$/) < 1,
  );
  if (missing.length) {
    throw new Error(`no pickaxe for ${missing.map((c) => c.name).join(", ")}`);
  }
  return "both citizens crafted a pickaxe at the same time";
}

async function easy(deps: SmokeDeps): Promise<void> {
  await must(deps, "difficulty easy", /difficulty has been set to Easy|already set to Easy/i);
}

async function food(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<string> {
  const who = citizens[0]!;
  let gathered: StepResult | undefined;
  for (let i = 0; i < FOOD_TRIES && !gathered?.success; i++) {
    // Fixture help, not the citizen's own find: a cow is put next to it.
    await must(deps, `execute at ${who.name} run summon minecraft:cow ~3 ~ ~`, /Summoned new Cow/i);
    await deps.wait(2_000);
    gathered = await who.run(`food#${i + 1}`, "gather_food");
  }
  if (!gathered?.success) throw new Error(`no food gathered (${gathered?.code ?? "no code"})`);
  // A new player is full, and a full player cannot eat. On peaceful nobody gets hungry and food fills up by itself, so the
  // rest is at easy until the meal is checked; the next step goes back to peaceful. Mobs can come then: harm fails the
  // step, and one that is only near is named.
  const near = new Set<string>();
  const healthy = citizens.map((citizen) => citizen.health());
  const look = () => citizens.forEach((c) => c.hostiles().forEach((name) => near.add(name)));
  const mobs = () => (near.size ? `; hostile mobs near: ${[...near].join(", ")}` : "");
  const unharmed = () => {
    const hurt = citizens.filter((citizen, i) => citizen.health() < healthy[i]!);
    if (hurt.length)
      throw new Error(`${hurt.map((c) => c.name).join(", ")} was hurt during the meal${mobs()}`);
  };
  await easy(deps);
  // Strong enough to work in seconds, and slow enough to stop well before starving.
  await must(deps, `effect give ${who.name} minecraft:hunger 60 63`, /Applied effect/i);
  const hungry = await until(deps, 30_000, () => {
    look();
    return who.food() <= 14;
  });
  await must(deps, `effect clear ${who.name}`, /Removed (every|all) effect/i);
  unharmed();
  if (!hungry) throw new Error(`never became hungry (food ${who.food()})${mobs()}`);
  const before = who.food();
  const eaten = await who.run("eat", "eat");
  const fed = eaten.success && (await until(deps, 5_000, () => who.food() > before));
  look();
  unharmed();
  if (!fed) throw new Error(`did not eat (${eaten.code ?? "food level unchanged"})${mobs()}`);
  return `got food and ate it (food ${before} to ${who.food()})${mobs()}`;
}

const FILLED = /Successfully filled|No blocks were filled/i;

/**
 * A cleared floor with a roof, each citizen standing on it with a bed in its hands. Each puts its own bed down and
 * sleeps in it, as in the demos: a bed the console placed would belong to nobody and be refused, and so is a bed without
 * a roof. Together, because the night is skipped only if both are in bed at the same time.
 */
async function prepareBerths(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<void> {
  const anchor = citizens[0]!.name;
  const at = (rest: string) => `execute at ${anchor} run ${rest}`;
  await must(deps, at("fill ~8 ~-1 ~-3 ~16 ~-1 ~7 minecraft:stone"), FILLED);
  await must(deps, at("fill ~8 ~ ~-3 ~16 ~2 ~7 minecraft:air"), FILLED);
  await must(deps, at("fill ~8 ~3 ~-3 ~16 ~3 ~7 minecraft:stone"), FILLED);
  // The anchor moves last: every position is counted from where it stood.
  for (const [i, citizen] of [...citizens.entries()].reverse()) {
    await must(deps, at(`tp ${citizen.name} ~12 ~ ~${i * 4}`), /Teleported/i);
    await must(deps, `give ${citizen.name} minecraft:red_bed 1`, /Gave 1/i);
  }
  await deps.wait(2_000);
}

async function sleepTonight(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<string> {
  await prepareBerths(deps, citizens);
  await must(deps, "time set 13000", /Set the time to 13000/i);
  await deps.wait(2_000);
  // The server skips the night only when both have been in bed together for 5 s, and a citizen gets up after 6 s. So one
  // that lies down more than a second later spoils it, and both try again, now beside beds that already stand.
  const start = deps.now();
  let problem = "";
  for (let i = 1; i <= SLEEP_TRIES && deps.now() - start < SLEEP_BUDGET_MS; i++) {
    const tried = await lieDown(deps, citizens, i);
    if (tried.night) return `${tried.night} (try ${i})`;
    problem = `${tried.problem} (${i} ${i === 1 ? "try" : "tries"})`;
    if (deps.now() >= deps.deadline || deps.stopReason()) break;
  }
  throw new Error(problem);
}

async function lieDown(
  deps: SmokeDeps,
  citizens: SmokeCitizen[],
  attempt: number,
): Promise<{ night?: string; problem?: string }> {
  const results = await Promise.all(
    citizens.map((citizen) => citizen.run(`sleep ${citizen.name}#${attempt}`, "sleep")),
  );
  const refused = citizens.flatMap((c, i) =>
    results[i]?.success ? [] : [`${c.name}: ${results[i]?.code ?? "failed"}`],
  );
  if (refused.length) return { problem: refused.join("; ") };
  await deps.wait(2_000);
  const up = citizens.every((citizen) => !citizen.sleeping());
  const time = citizens[0]!.timeOfDay();
  if (!up) return { problem: "a citizen is still in bed" };
  if (time >= 12_000) return { problem: `the night was not skipped (time ${time})` };
  return { night: `both slept, the night was skipped (time ${time}) and both got up` };
}

const ZOMBIE = "@e[type=minecraft:zombie,tag=smoke_zombie]";

/**
 * One zombie, at the demos' difficulty, against a citizen that chose to defend. Peaceful again afterwards, whatever
 * happened. The runner reports a death as this step's failure.
 */
async function combat(deps: SmokeDeps, [fighter]: SmokeCitizen[]): Promise<string> {
  const who = fighter!;
  const at = (rest: string) => `execute at ${who.name} run ${rest}`;
  const before = who.respawns();
  let detail = "";
  let problem: unknown;
  try {
    // Fixture help: open level ground, full health and a sword. In the demos a citizen makes its own.
    await must(deps, at("fill ~-3 ~-1 ~-4 ~8 ~-1 ~4 minecraft:stone"), FILLED);
    await must(deps, at("fill ~-3 ~ ~-4 ~8 ~3 ~4 minecraft:air"), FILLED);
    await must(deps, `effect give ${who.name} minecraft:instant_health 1 5`, /Applied effect/i);
    await must(deps, `give ${who.name} minecraft:stone_sword 1`, /Gave 1/i);
    await easy(deps);
    // The helmet keeps the sun from killing it, so only the citizen can.
    await must(
      deps,
      at(
        `summon minecraft:zombie ~5 ~ ~ {Tags:["smoke_zombie"],IsBaby:0b,PersistenceRequired:1b,` +
          `equipment:{head:{id:"minecraft:iron_helmet",count:1}}}`,
      ),
      /Summoned new Zombie/i,
    );
    await deps.wait(1_000);
    const health = who.health();
    let result: StepResult | undefined;
    for (let i = 0; i < DEFEND_TRIES && !result?.success && who.respawns() === before; i++) {
      result = await who.run(`defend#${i + 1}`, "defend");
    }
    if (!result?.success) throw new Error(`did not win the fight (${result?.code ?? "no code"})`);
    const { hits } = (result.data ?? {}) as { hits?: number };
    if (!hits) throw new Error("the zombie went away without being hit");
    await deps.wait(2_000);
    // The server's word, not the citizen's: "Test failed" means that it found no such zombie.
    await must(deps, `execute if entity ${ZOMBIE}`, /Test failed/i);
    detail = `beat one zombie in ${hits} swings (health ${health} to ${who.health()})`;
  } catch (error) {
    problem = error;
  }
  const peaceful = await deps.command(
    "difficulty peaceful",
    /difficulty has been set to Peaceful|already set to Peaceful/i,
  );
  if (problem) throw problem;
  if (who.respawns() > before) throw new Error(`${who.name} died in the fight`);
  if (!peaceful) throw new Error("the difficulty was not set back to peaceful");
  return detail;
}

/** Where the server says a player is. */
async function serverPosition(deps: SmokeDeps, name: string): Promise<[number, number, number]> {
  const found = await must(
    deps,
    `data get entity ${name} Pos`,
    new RegExp(
      `${name} has the following entity data: \\[(-?[\\d.]+)d, (-?[\\d.]+)d, (-?[\\d.]+)d`,
    ),
  );
  return [Number(found[1]), Number(found[2]), Number(found[3])];
}

/** The citizen walks, and the server must have seen it move. */
async function stillActs(deps: SmokeDeps, citizen: SmokeCitizen): Promise<void> {
  const from = await serverPosition(deps, citizen.name);
  for (let i = 0; i < 3; i++) {
    await citizen.run(`after death ${citizen.name}#${i + 1}`, "explore");
    const to = await serverPosition(deps, citizen.name);
    if (Math.hypot(to[0] - from[0], to[2] - from[2]) >= 2) return;
  }
  throw new Error(`the server saw no movement from ${citizen.name}`);
}

async function deathAndRespawn(deps: SmokeDeps, [worker, victim]: SmokeCitizen[]): Promise<string> {
  const dies = victim!;
  const before = dies.respawns();
  deps.expectDeath(dies.name);
  await must(deps, `kill ${dies.name}`, /Killed/i);
  if (!(await until(deps, 60_000, () => dies.respawns() > before))) {
    throw new Error(`${dies.name} did not respawn within 60 s`);
  }
  await deps.wait(3_000);
  await stillActs(deps, worker!);
  await stillActs(deps, dies);
  return `${dies.name} respawned and the server saw both citizens move`;
}

/** Run the steps in order. One failing does not hide the others. */
export async function runLaterSteps(
  deps: SmokeDeps,
  citizens: [SmokeCitizen, SmokeCitizen],
): Promise<StepOutcome[]> {
  const steps = [
    ["3 craft side by side", craftSideBySide],
    ["4 food", food],
    ["5 sleep", sleepTonight],
    ["6 combat", combat],
    ["7 death and respawn", deathAndRespawn],
  ] as const;
  const outcomes: StepOutcome[] = [];
  // Counted on from step to step, so that a death between two steps is not lost either.
  let known = deps.unplannedDeaths().length;
  for (const [step, action] of steps) {
    const stop =
      deps.stopReason() ?? (deps.now() >= deps.deadline ? "time limit reached" : undefined);
    let outcome: StepOutcome;
    if (stop) {
      outcome = { step, status: "not_reached", detail: stop };
    } else {
      try {
        await calm(deps);
        outcome = { step, status: "passed", detail: await action(deps, citizens) };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        outcome = { step, status: "failed", detail };
      }
      // The news of a death can come just after the action that ended in it.
      await deps.wait(1_000);
      // Passing means nobody was lost on the way, and a death is named whatever else went wrong.
      const deaths = deps.unplannedDeaths();
      const lost =
        deaths.length > known
          ? `a citizen died: ${deaths.slice(known).join(", ")}`
          : outcome.status === "passed"
            ? deps.stopReason()
            : undefined;
      known = deaths.length;
      if (lost) {
        const also = outcome.status === "failed" ? `; ${outcome.detail}` : "";
        outcome = { step, status: "failed", detail: lost + also };
      }
    }
    deps.out("smoke_step", outcome);
    outcomes.push(outcome);
  }
  return outcomes;
}
