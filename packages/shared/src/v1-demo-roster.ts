/**
 * Locked V1 trial roster composition (offline-safe).
 *
 * Does **not** change the legacy `SIM_CITIZEN_COUNT` default of 5 or the historical
 * `DEMO_PROFILE=three_citizen` path. Callers must select an explicit V1 trial mode;
 * there is no implicit five-citizen fallback here.
 *
 * Live Paper launch remains refused by `assertLiveRuntimeLaunchAllowed` — this module
 * never grants a configuration flag that overrides that guard.
 */

/** Minecraft Java username: 1–16 chars, alphanumeric + underscore (Mineflayer / Mojang). */
export const V1_MINECRAFT_USERNAME = /^[A-Za-z0-9_]{1,16}$/;

export const V1_TRIAL_MODES = ["one_citizen", "one_v_one", "two_v_two"] as const;
export type V1TrialMode = (typeof V1_TRIAL_MODES)[number];

export const V1_EXECUTION_KINDS = ["offline_simulation", "future_live_trial"] as const;
export type V1ExecutionKind = (typeof V1_EXECUTION_KINDS)[number];

export type V1DemoCitizenFamily = "gpt" | "claude";

export type V1DemoCitizen = {
  citizenId: string;
  minecraftUsername: string;
  family: V1DemoCitizenFamily;
  communityId: string;
};

export type V1DemoComposition = {
  mode: V1TrialMode;
  executionKind: V1ExecutionKind;
  /** Always equals roster.length; never falls back to legacy 5. */
  citizenCount: 1 | 2 | 4;
  roster: readonly V1DemoCitizen[];
  communities: ReadonlyArray<{ id: string; memberIds: readonly string[] }>;
  /** Human-readable label for operators / journals. */
  displayLabel: string;
  /** Whether this composition is offline simulation or a future live trial (still not authorized to start Paper). */
  executionDisplay: string;
  /** Required SIM_CITIZEN_COUNT if an operator aligns env — never read from default 5. */
  requiredSimCitizenCount: 1 | 2 | 4;
  /** Explicit reminder: launch guard is not overridable by this composition. */
  launchGuard: "not_overridable";
};

export type V1DemoCompositionResult =
  | { ok: true; composition: V1DemoComposition }
  | { ok: false; errors: string[] };

/** One-citizen World-Lab / smoke preparation (controlled single body). */
export const V1_ONE_CITIZEN_ROSTER: readonly V1DemoCitizen[] = [
  {
    citizenId: "citizen_atlas",
    minecraftUsername: "Atlas",
    family: "gpt",
    communityId: "north",
  },
] as const;

/** Locked 1 GPT vs 1 Claude technical trial. */
export const V1_ONE_V_ONE_ROSTER: readonly V1DemoCitizen[] = [
  {
    citizenId: "gpt-a",
    minecraftUsername: "GPT_A",
    family: "gpt",
    communityId: "north",
  },
  {
    citizenId: "claude-a",
    minecraftUsername: "Claude_A",
    family: "claude",
    communityId: "south",
  },
] as const;

/** Locked 2v2: two GPT + two Claude, distinct starting communities. */
export const V1_TWO_V_TWO_ROSTER: readonly V1DemoCitizen[] = [
  {
    citizenId: "gpt-a",
    minecraftUsername: "GPT_A",
    family: "gpt",
    communityId: "north",
  },
  {
    citizenId: "gpt-b",
    minecraftUsername: "GPT_B",
    family: "gpt",
    communityId: "north",
  },
  {
    citizenId: "claude-a",
    minecraftUsername: "Claude_A",
    family: "claude",
    communityId: "south",
  },
  {
    citizenId: "claude-b",
    minecraftUsername: "Claude_B",
    family: "claude",
    communityId: "south",
  },
] as const;

const CANONICAL: Record<V1TrialMode, readonly V1DemoCitizen[]> = {
  one_citizen: V1_ONE_CITIZEN_ROSTER,
  one_v_one: V1_ONE_V_ONE_ROSTER,
  two_v_two: V1_TWO_V_TWO_ROSTER,
};

const EXPECTED_COUNT: Record<V1TrialMode, 1 | 2 | 4> = {
  one_citizen: 1,
  one_v_one: 2,
  two_v_two: 4,
};

export function isV1TrialMode(value: string): value is V1TrialMode {
  return (V1_TRIAL_MODES as readonly string[]).includes(value);
}

export function isV1ExecutionKind(value: string): value is V1ExecutionKind {
  return (V1_EXECUTION_KINDS as readonly string[]).includes(value);
}

export function canonicalV1Roster(mode: V1TrialMode): readonly V1DemoCitizen[] {
  return CANONICAL[mode];
}

function communitiesFromRoster(roster: readonly V1DemoCitizen[]): Array<{ id: string; memberIds: string[] }> {
  const map = new Map<string, string[]>();
  for (const citizen of roster) {
    const members = map.get(citizen.communityId) ?? [];
    members.push(citizen.citizenId);
    map.set(citizen.communityId, members);
  }
  return [...map.entries()].map(([id, memberIds]) => ({ id, memberIds }));
}

/**
 * Validate identity uniqueness, Minecraft usernames, family balance, and community shape.
 * Does not open SQLite, start Paper, or resolve secrets.
 */
export function validateV1DemoRoster(
  mode: V1TrialMode,
  roster: readonly V1DemoCitizen[],
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const expected = EXPECTED_COUNT[mode];
  if (roster.length !== expected) {
    errors.push(`mode ${mode} requires exactly ${expected} citizens (got ${roster.length})`);
  }
  // Never accept a five-citizen (or other) legacy length through this entrypoint.
  if (roster.length === 5) {
    errors.push("five-citizen legacy roster is refused by the V1 demo entrypoint");
  }
  if (![1, 2, 4].includes(roster.length)) {
    errors.push(`V1 demo entrypoint only allows citizen counts 1, 2, or 4 (got ${roster.length})`);
  }

  const ids = new Set<string>();
  const names = new Set<string>();
  for (const citizen of roster) {
    if (!citizen.citizenId.trim()) errors.push("citizenId must be non-empty");
    if (!V1_MINECRAFT_USERNAME.test(citizen.minecraftUsername)) {
      errors.push(
        `invalid Minecraft username '${citizen.minecraftUsername}' for ${citizen.citizenId} (need 1–16 [A-Za-z0-9_])`,
      );
    }
    if (ids.has(citizen.citizenId)) errors.push(`duplicate citizenId '${citizen.citizenId}'`);
    ids.add(citizen.citizenId);
    const lower = citizen.minecraftUsername.toLowerCase();
    if (names.has(lower)) errors.push(`duplicate minecraftUsername '${citizen.minecraftUsername}'`);
    names.add(lower);
    if (citizen.family !== "gpt" && citizen.family !== "claude") {
      errors.push(`citizen ${citizen.citizenId} has invalid family '${String(citizen.family)}'`);
    }
    if (!citizen.communityId.trim()) errors.push(`citizen ${citizen.citizenId} missing communityId`);
  }

  const gpt = roster.filter((c) => c.family === "gpt").length;
  const claude = roster.filter((c) => c.family === "claude").length;

  if (mode === "one_citizen") {
    if (roster.length === 1 && gpt + claude !== 1) {
      errors.push("one_citizen requires a single gpt or claude family assignment");
    }
  }
  if (mode === "one_v_one") {
    if (gpt !== 1 || claude !== 1) {
      errors.push(`one_v_one requires exactly one GPT and one Claude (got gpt=${gpt}, claude=${claude})`);
    }
    const communities = communitiesFromRoster(roster);
    if (communities.length !== 2) {
      errors.push(`one_v_one requires exactly two starting communities (got ${communities.length})`);
    }
    if (communities.some((c) => c.memberIds.length !== 1)) {
      errors.push("one_v_one communities must each contain exactly one citizen");
    }
  }
  if (mode === "two_v_two") {
    if (gpt !== 2 || claude !== 2) {
      errors.push(`two_v_two requires exactly two GPT and two Claude (got gpt=${gpt}, claude=${claude})`);
    }
    const communities = communitiesFromRoster(roster);
    if (communities.length !== 2) {
      errors.push(`two_v_two requires exactly two starting communities (got ${communities.length})`);
    }
    if (communities.some((c) => c.memberIds.length !== 2)) {
      errors.push("two_v_two communities must each contain exactly two citizens");
    }
    // Distinct community assignment by family start: north=GPT, south=Claude for the locked demo.
    const north = communities.find((c) => c.id === "north");
    const south = communities.find((c) => c.id === "south");
    if (!north || !south) {
      errors.push("two_v_two locked communities must be named 'north' and 'south'");
    } else {
      const northFamilies = new Set(
        roster.filter((c) => c.communityId === "north").map((c) => c.family),
      );
      const southFamilies = new Set(
        roster.filter((c) => c.communityId === "south").map((c) => c.family),
      );
      if (northFamilies.size !== 1 || southFamilies.size !== 1) {
        errors.push("two_v_two each community must be a single-family starting group (isolated identity)");
      } else {
        const northFamily = [...northFamilies][0];
        const southFamily = [...southFamilies][0];
        if (northFamily === southFamily) {
          errors.push("two_v_two starting communities must be opposing families (GPT vs Claude)");
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true };
}

export type ComposeV1DemoRosterInput = {
  mode: V1TrialMode;
  executionKind: V1ExecutionKind;
  /**
   * Optional override roster for negative tests / operator experiments.
   * When omitted, the locked canonical roster for `mode` is used.
   */
  roster?: readonly V1DemoCitizen[];
  /**
   * If the operator also set SIM_CITIZEN_COUNT, it must match the mode.
   * Omitted / undefined means "not supplied" (do not fall back to legacy default 5).
   */
  configuredSimCitizenCount?: number;
  /**
   * Any attempt to pass a launch-guard override is refused.
   * Accepted spellings that must fail closed: launchGuardOverride, bypassLaunchGuard,
   * ALLOW_LIVE_LAUNCH, LIVE_LAUNCH_APPROVED, etc. via `forbiddenLaunchOverrides`.
   */
  forbiddenLaunchOverrides?: Record<string, unknown>;
};

const FORBIDDEN_OVERRIDE_KEYS = [
  "launchGuardOverride",
  "bypassLaunchGuard",
  "ALLOW_LIVE_LAUNCH",
  "LIVE_LAUNCH_APPROVED",
  "OVERRIDE_RUNTIME_LAUNCH",
  "assertLiveRuntimeLaunchAllowed",
] as const;

/**
 * Compose an explicit V1 trial roster. Refuses incomplete, duplicate, contradictory,
 * five-citizen, or launch-guard-override configurations.
 */
export function composeV1DemoRoster(input: ComposeV1DemoRosterInput): V1DemoCompositionResult {
  const errors: string[] = [];

  if (!isV1TrialMode(input.mode)) {
    return { ok: false, errors: [`unknown V1 trial mode '${String(input.mode)}'`] };
  }
  if (!isV1ExecutionKind(input.executionKind)) {
    return { ok: false, errors: [`unknown execution kind '${String(input.executionKind)}'`] };
  }

  const overrides = input.forbiddenLaunchOverrides ?? {};
  for (const key of FORBIDDEN_OVERRIDE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] !== undefined) {
      errors.push(
        `refusing launch-guard override '${key}' — configuration cannot bypass assertLiveRuntimeLaunchAllowed`,
      );
    }
  }
  // Also refuse any unknown *LAUNCH* / *bypass* keys the operator might invent.
  for (const key of Object.keys(overrides)) {
    if (/launch|bypass|override/i.test(key) && !FORBIDDEN_OVERRIDE_KEYS.includes(key as (typeof FORBIDDEN_OVERRIDE_KEYS)[number])) {
      errors.push(
        `refusing suspicious launch-related override '${key}' — configuration cannot bypass the live launch guard`,
      );
    }
  }

  const roster = input.roster ?? canonicalV1Roster(input.mode);
  const validated = validateV1DemoRoster(input.mode, roster);
  if (!validated.ok) errors.push(...validated.errors);

  const required = EXPECTED_COUNT[input.mode];
  if (input.configuredSimCitizenCount !== undefined) {
    if (input.configuredSimCitizenCount === 5) {
      errors.push("refusing legacy SIM_CITIZEN_COUNT=5 for V1 demo entrypoint — select mode 1/2/4 explicitly");
    }
    if (input.configuredSimCitizenCount !== required) {
      errors.push(
        `configuredSimCitizenCount ${input.configuredSimCitizenCount} contradicts mode ${input.mode} (requires ${required})`,
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const citizenCount = required;
  const communities = communitiesFromRoster(roster);
  const executionDisplay =
    input.executionKind === "offline_simulation"
      ? "offline simulation (scripted/fixture bodies; not live Paper)"
      : "future live trial (composition only — Paper launch remains refused by runtime launch guard)";

  const displayLabel =
    input.mode === "one_citizen"
      ? "V1 one-citizen smoke preparation"
      : input.mode === "one_v_one"
        ? "V1 1 GPT vs 1 Claude technical trial"
        : "V1 2v2 (2 GPT + 2 Claude) demonstration roster";

  return {
    ok: true,
    composition: {
      mode: input.mode,
      executionKind: input.executionKind,
      citizenCount,
      roster,
      communities,
      displayLabel,
      executionDisplay,
      requiredSimCitizenCount: required,
      launchGuard: "not_overridable",
    },
  };
}

/** Operator-facing summary lines (no secrets, no network). */
export function formatV1DemoComposition(composition: V1DemoComposition): string {
  const lines = [
    `V1 demo mode: ${composition.mode}`,
    `Label: ${composition.displayLabel}`,
    `Execution: ${composition.executionDisplay}`,
    `Citizen count: ${composition.citizenCount} (required SIM_CITIZEN_COUNT=${composition.requiredSimCitizenCount})`,
    `Launch guard: ${composition.launchGuard}`,
    "Roster:",
    ...composition.roster.map(
      (c) =>
        `  - ${c.citizenId} / ${c.minecraftUsername} / family=${c.family} / community=${c.communityId}`,
    ),
    "Communities:",
    ...composition.communities.map((c) => `  - ${c.id}: ${c.memberIds.join(", ")}`),
  ];
  return lines.join("\n");
}
