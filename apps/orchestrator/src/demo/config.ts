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
      .array(z.object({ id: z.string().min(1), memberIds: z.array(z.string()).length(2) }).strict())
      .length(2),
    citizens: z.array(z.unknown()).length(4),
  })
  .strict();

export type DemoConfig = Omit<z.infer<typeof demoSchema>, "citizens"> & {
  citizens: CitizenAssignment[];
};

export function parseDemoConfig(json: string): DemoConfig {
  const raw = demoSchema.parse(JSON.parse(json));
  const citizens = parseCitizenAssignments(JSON.stringify(raw.citizens));
  const problems: string[] = [];

  const ids = citizens.map((c) => c.citizenId);
  if (new Set(ids).size !== 4) problems.push("the four citizenId values must be different");
  if (new Set(citizens.map((c) => c.citizenName.toLowerCase())).size !== 4)
    problems.push("the four citizenName values must be different (ignoring case)");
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
  for (const family of ["gpt", "claude"] as const) {
    if (citizens.filter((c) => c.family === family).length !== 2)
      problems.push(`the demo needs exactly 2 ${family} citizens`);
  }
  if (raw.communities[0]!.id === raw.communities[1]!.id)
    problems.push("the two communities need different ids");
  const members = raw.communities.flatMap((c) => c.memberIds);
  if (new Set(members).size !== 4 || !members.every((m) => ids.includes(m)))
    problems.push("the two communities must hold the four citizens, two each, none twice");

  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { ...raw, citizens };
}
