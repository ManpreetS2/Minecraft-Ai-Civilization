/**
 * Steps 3 to 6 of `docs/SMOKE-7-PLAN.md`: crafting side by side, food, sleep, and one death with a respawn.
 * The smoke fixture supplies the real server and citizens; everything here can be tested without them.
 */

export type StepResult = {
  success: boolean;
  code?: string;
  data?: unknown;
};

export type BedSpot = { x: number; y: number; z: number };

export type SmokeCitizen = {
  /** Server user name. */
  name: string;
  run(
    label: string,
    goal: string,
    task: string,
    action: string,
    item?: string,
  ): Promise<StepResult>;
  inventory(): Record<string, number>;
  food(): number;
  timeOfDay(): number;
  sleeping(): boolean;
  sleep(bed: BedSpot): Promise<StepResult>;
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
  /** Deaths so far that no step asked for. */
  unplannedDeaths(): number;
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
      await citizen.run(`wood ${citizen.name}#${i + 1}`, "gather_wood", "gather_wood", "mineBlock");
    }
  }
  const results = await Promise.all(
    citizens.map((citizen) =>
      citizen.run(
        `craft ${citizen.name}`,
        "craft_tools",
        "craft_tools",
        "obtainItem",
        "wooden_pickaxe",
      ),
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

async function food(deps: SmokeDeps, [eater]: SmokeCitizen[]): Promise<string> {
  const who = eater!;
  let gathered: StepResult | undefined;
  for (let i = 0; i < FOOD_TRIES && !gathered?.success; i++) {
    // Fixture help, not the citizen's own find: a cow is put next to it.
    await must(deps, `execute at ${who.name} run summon minecraft:cow ~3 ~ ~`, /Summoned new Cow/i);
    await deps.wait(2_000);
    gathered = await who.run(`food#${i + 1}`, "gather_food", "gather_food", "gatherFood");
  }
  if (!gathered?.success) throw new Error(`no food gathered (${gathered?.code ?? "no code"})`);
  // A new player is full, and a full player cannot eat.
  await must(deps, `effect give ${who.name} minecraft:hunger 60 255`, /Applied effect/i);
  const hungry = await until(deps, 30_000, () => who.food() <= 14);
  await must(deps, `effect clear ${who.name}`, /Removed (every|all) effect/i);
  if (!hungry) throw new Error(`never became hungry (food ${who.food()})`);
  const before = who.food();
  const eaten = await who.run("eat", "eat", "eat_food", "eatFood");
  if (!eaten.success || !(await until(deps, 5_000, () => who.food() > before))) {
    throw new Error(`did not eat (${eaten.code ?? "food level unchanged"})`);
  }
  return `got food and ate it (food ${before} to ${who.food()})`;
}

/**
 * A cleared floor away from the shelter, two beds on it and each citizen next to its own, so both can lie
 * down together: the night is skipped only if they are in bed at the same time.
 */
async function prepareBeds(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<BedSpot[]> {
  const anchor = citizens[0]!.name;
  const at = (rest: string) => `execute at ${anchor} run ${rest}`;
  const filled = /Successfully filled|No blocks were filled/i;
  await must(deps, at("fill ~9 ~-1 ~-1 ~13 ~-1 ~3 minecraft:stone"), filled);
  await must(deps, at("fill ~9 ~ ~-1 ~13 ~2 ~3 minecraft:air"), filled);
  const changed = /Changed the block at (-?\d+), (-?\d+), (-?\d+)/i;
  const beds: BedSpot[] = [];
  for (const i of citizens.keys()) {
    const place = (dx: number, part: string) =>
      must(
        deps,
        at(`setblock ~${dx} ~ ~${i * 2} minecraft:red_bed[part=${part},facing=east]`),
        changed,
      );
    const foot = await place(11, "foot");
    await place(12, "head");
    beds.push({ x: Number(foot[1]), y: Number(foot[2]), z: Number(foot[3]) });
  }
  // The anchor moves last: every position is counted from where it stood.
  for (const [i, citizen] of [...citizens.entries()].reverse()) {
    await must(deps, at(`tp ${citizen.name} ~10 ~ ~${i * 2}`), /Teleported/i);
  }
  await deps.wait(2_000);
  return beds;
}

async function sleepTonight(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<string> {
  const beds = await prepareBeds(deps, citizens);
  await must(deps, "time set 13000", /Set the time to 13000/i);
  await deps.wait(2_000);
  const results = await Promise.all(citizens.map((citizen, i) => citizen.sleep(beds[i]!)));
  const refused = citizens.flatMap((c, i) =>
    results[i]?.success ? [] : [`${c.name}: ${results[i]?.code ?? "failed"}`],
  );
  if (refused.length) throw new Error(refused.join("; "));
  await deps.wait(2_000);
  const up = citizens.every((citizen) => !citizen.sleeping());
  const time = citizens[0]!.timeOfDay();
  if (!up) throw new Error("a citizen is still in bed");
  if (time >= 12_000) throw new Error(`the night was not skipped (time ${time})`);
  return `both slept, the night was skipped (time ${time}) and both got up`;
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
    await citizen.run(`after death ${citizen.name}#${i + 1}`, "explore", "wander", "wander");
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
    ["6 death and respawn", deathAndRespawn],
  ] as const;
  const outcomes: StepOutcome[] = [];
  for (const [step, action] of steps) {
    const stop =
      deps.stopReason() ?? (deps.now() >= deps.deadline ? "time limit reached" : undefined);
    let outcome: StepOutcome;
    if (stop) {
      outcome = { step, status: "not_reached", detail: stop };
    } else {
      try {
        const died = deps.unplannedDeaths();
        await calm(deps);
        const detail = await action(deps, citizens);
        // Passing means nobody was lost on the way.
        const lost =
          deps.unplannedDeaths() > died ? "a citizen died during this step" : deps.stopReason();
        outcome = lost
          ? { step, status: "failed", detail: lost }
          : { step, status: "passed", detail };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        outcome = { step, status: "failed", detail };
      }
    }
    deps.out("smoke_step", outcome);
    outcomes.push(outcome);
  }
  return outcomes;
}
