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
  /** A reason to stop the whole run, such as an unexpected death or a lost body. */
  stopReason(): string | undefined;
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
  // Fixture help, not the citizen's own find: a cow is put next to it.
  await must(deps, `execute at ${who.name} run summon minecraft:cow ~4 ~ ~`, /Summoned new Cow/i);
  await deps.wait(2_000);
  let gathered: StepResult | undefined;
  for (let i = 0; i < FOOD_TRIES && !gathered?.success; i++) {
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
  if (!eaten.success || who.food() <= before) {
    throw new Error(`did not eat (${eaten.code ?? "food level unchanged"})`);
  }
  return `got food and ate it (food ${before} to ${who.food()})`;
}

/** Both beds are placed from the same citizen's spot, so they cannot overlap. */
async function bedFor(deps: SmokeDeps, anchor: SmokeCitizen, dz: number): Promise<BedSpot> {
  const changed = /Changed the block at (-?\d+), (-?\d+), (-?\d+)/i;
  const place = (dx: number, part: string) =>
    must(
      deps,
      `execute at ${anchor.name} run setblock ~${dx} ~ ~${dz} minecraft:red_bed[part=${part},facing=east]`,
      changed,
    );
  const foot = await place(2, "foot");
  await place(3, "head");
  return { x: Number(foot[1]), y: Number(foot[2]), z: Number(foot[3]) };
}

async function sleepTonight(deps: SmokeDeps, citizens: SmokeCitizen[]): Promise<string> {
  // Peaceful removes hostile mobs, which would refuse the bed.
  await must(deps, "difficulty peaceful", /difficulty has been set to Peaceful/i);
  const beds: BedSpot[] = [];
  for (const i of citizens.keys()) beds.push(await bedFor(deps, citizens[0]!, i * 2));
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

async function deathAndRespawn(deps: SmokeDeps, [worker, victim]: SmokeCitizen[]): Promise<string> {
  const dies = victim!;
  const before = dies.respawns();
  await must(deps, `kill ${dies.name}`, /Killed/i);
  if (!(await until(deps, 60_000, () => dies.respawns() > before))) {
    throw new Error(`${dies.name} did not respawn within 60 s`);
  }
  for (const citizen of [worker!, dies]) {
    const seen = await citizen.run(
      `after death ${citizen.name}`,
      "explore",
      "observe",
      "observeNearby",
    );
    if (!seen.success) throw new Error(`${citizen.name} cannot act (${seen.code ?? "failed"})`);
  }
  return `${dies.name} respawned and both citizens still act`;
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
        outcome = { step, status: "passed", detail: await action(deps, citizens) };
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
