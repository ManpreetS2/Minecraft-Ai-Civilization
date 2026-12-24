import { z } from "zod";
import { parseCitizenAssignments, type CitizenAssignment } from "@civ/cognition/routing";
import { isMechanicsProbeUsername } from "@civ/shared";

/** One run. It names the data folder, so a new run needs a new id. */
export const demoRunId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

/** Strict everywhere: a misspelled field must not silently mean "no limit" or "default". */
const demoSchema = z
  .object({
    runId: demoRunId,
    runMinutes: z
      .number()
      .positive()
      .max(24 * 60)
      .default(60),
    decisionCooldownSeconds: z.number().int().positive().default(60),
    paidRequests: z
      .object({
        ownerApprovalReference: z.string().min(1),
        maxRequests: z.number().int().positive(),
        expiresAt: z.string().min(1),
      })
      .strict()
      .nullable()
      .default(null),
    spend: z
      .object({
        maxConcurrency: z.number().int().min(1).max(8),
        maxRequestsPerRun: z.number().int().nonnegative(),
        spendAllowanceUsd: z.number().nonnegative(),
      })
      .strict(),
    communities: z
      .array(
        z.object({ id: z.string().min(1), memberIds: z.array(z.string()).min(1).max(2) }).strict(),
      )
      .max(2),
    /** Four for the public 2v2 demo, two for the 1v1 technical trial, one for a solo run. */
    citizens: z
      .array(z.unknown())
      .refine(
        (c) => c.length === 1 || c.length === 2 || c.length === 4,
        "needs 4 citizens (2v2), 2 (1v1) or 1 (solo)",
      ),
  })
  .strict();

export type DemoConfig = Omit<z.infer<typeof demoSchema>, "citizens"> & {
  citizens: CitizenAssignment[];
};

export function parseDemoConfig(json: string): DemoConfig {
  const raw = demoSchema.parse(JSON.parse(json));
  const citizens = parseCitizenAssignments(JSON.stringify(raw.citizens));
  const problems: string[] = [];
  const count = citizens.length;
  const each = count / 2;

  const ids = citizens.map((c) => c.citizenId);
  if (new Set(ids).size !== count) problems.push("the citizenId values must be different");
  if (new Set(citizens.map((c) => c.citizenName.toLowerCase())).size !== count)
    problems.push("the citizenName values must be different (ignoring case)");
  for (const citizen of citizens) {
    const name = citizen.citizenName;
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name))
      problems.push(`'${name}' is not a legal Minecraft user name (3-16 letters, digits or _)`);
    else if (isMechanicsProbeUsername(name)) problems.push(`'${name}' is reserved for test probes`);
    if (citizen.limits?.maxRequests === undefined || citizen.limits.spendAllowanceUsd === undefined)
      problems.push(`${name}: set limits.maxRequests and limits.spendAllowanceUsd`);
    // A fallback would make decisions that are not this citizen's model's.
    if (citizen.fallback && citizen.fallback.kind !== "none")
      problems.push(`${name}: the demo allows no fallback`);
  }
  if (count === 1) {
    // A group's name and rules would tell a citizen who is alone about others.
    if (raw.communities.length > 0) problems.push("a solo citizen has no communities: use []");
    if (problems.length > 0) throw new Error(problems.join("\n"));
    return { ...raw, citizens };
  }
  if (raw.communities.length !== 2) {
    throw new Error([...problems, `${count} citizens need two communities`].join("\n"));
  }
  for (const family of ["gpt", "claude"] as const) {
    if (citizens.filter((c) => c.family === family).length !== each)
      problems.push(`a run of ${count} citizens needs exactly ${each} ${family}`);
  }
  if (raw.communities[0]!.id === raw.communities[1]!.id)
    problems.push("the two communities need different ids");
  const members = raw.communities.flatMap((c) => c.memberIds);
  if (
    raw.communities.some((c) => c.memberIds.length !== each) ||
    new Set(members).size !== count ||
    !members.every((m) => ids.includes(m))
  )
    problems.push(
      `the two communities must hold the ${count} citizens, ${each === 1 ? "one" : "two"} each, none twice`,
    );

  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { ...raw, citizens };
}
