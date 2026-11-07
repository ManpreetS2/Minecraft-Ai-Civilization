import { verifyHashChain } from "./hash-chain-verifier.js";
import { verifySingleAction } from "./action-verifier.js";
import { auditInformationBoundaries, buildDirectory } from "./information-verifier.js";
import { auditInventoryConservation } from "./inventory-verifier.js";
import { auditDurationAndTicks } from "./duration-verifier.js";
import type { SourceAttestation } from "./types.js";
import type { KeyObject } from "node:crypto";
import { redactSensitiveData } from "./redactor.js";
import type {
  ActionAttemptEvidence,
  ActionObservationEvidence,
  ActionVerificationResult,
  MissingEvidenceItem,
  OverallValidationStatus,
  SimulationMode,
  ValidationReport,
} from "./types.js";
import type {
  EventStreamItem,
  JournalRow,
  PersistentFactItem,
  ValidatedManifest,
} from "./schemas.js";

export type ValidatorInput = {
  manifest?: ValidatedManifest;
  experimentId?: string;
  sourceSha?: string;
  runId?: string;
  citizens?: string[];
  rawJournalLines?: string[];
  journalRows?: JournalRow[];
  events?: EventStreamItem[];
  deliveries?: Array<{ citizenId: string; eventId: string; deliveredAt: string }>;
  facts?: PersistentFactItem[];
  finalInventories?: Record<string, Record<string, number>>;
  citizenPositionsHistory?: Map<string, Array<{ x: number; y: number; z: number }>>;
  sourceAttestation?: SourceAttestation;
  trustedAuthorities?: string[];
  trustedKeys?: Record<string, string | KeyObject> | Map<string, string | KeyObject>;
};

export function validateExperimentEvidence(input: ValidatorInput): ValidationReport {
  const violations: Array<{
    code: string;
    citizenId?: string;
    description: string;
    severity: "ERROR" | "WARNING";
  }> = [];

  const notProven: MissingEvidenceItem[] = [];

  // 1. Determine simulation mode (Mission 006: never upgrade to real_minecraft solely from path or audience)
  let mode: SimulationMode = "offline_simulated";

  // 2. Hash chain verification (if raw journal lines provided)
  let hashChainAudit: {
    valid: boolean;
    totalRows: number;
    brokenSeq?: number;
    error?: string;
  } = {
    valid: false,
    totalRows: 0,
    error: "No journal lines provided",
  };

  if (input.rawJournalLines && input.rawJournalLines.length > 0) {
    hashChainAudit = verifyHashChain(input.rawJournalLines);
    if (!hashChainAudit.valid) {
      violations.push({
        code: "CORRUPTED_HASH_CHAIN",
        description: hashChainAudit.error ?? "Operator journal hash chain failed verification",
        severity: "ERROR",
      });
    }
  } else {
    notProven.push({
      code: "NO_HASH_CHAIN_EVIDENCE",
      description: "Cryptographic operator journal hash chain not supplied",
      missingFields: ["rawJournalLines"],
    });
  }

  // 3. Process Journal Rows & Resolve Identities
  const journalRows: JournalRow[] = input.journalRows ?? [];
  const startRows = journalRows.filter((r) => r.kind === "start");
  const startRow = startRows[0];

  // QA67-M4: caller-supplied journalRows vs rawJournalLines binding
  if (
    input.rawJournalLines &&
    input.rawJournalLines.length > 0 &&
    journalRows.length > 0
  ) {
    const rawParsed: Array<Record<string, unknown>> = [];
    for (const line of input.rawJournalLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rawParsed.push(JSON.parse(trimmed));
      } catch {
        // syntax error handled by hash chain
      }
    }
    for (const row of journalRows) {
      const raw = rawParsed.find((p) => p.seq === row.seq);
      if (!raw) {
        violations.push({
          code: "RAW_JOURNAL_ROW_MISMATCH",
          description: `journalRow seq ${row.seq} does not exist in rawJournalLines evidence.`,
          severity: "ERROR",
        });
      } else {
        if (raw.kind !== row.kind || raw.at !== row.at) {
          violations.push({
            code: "RAW_JOURNAL_ROW_MISMATCH",
            description: `journalRow seq ${row.seq} (${row.kind}) diverges from rawJournalLines evidence.`,
            severity: "ERROR",
          });
        } else if (row.kind === "action_observation") {
          const beforeMatch =
            JSON.stringify(raw.beforeInventory ?? {}) ===
            JSON.stringify(row.beforeInventory ?? {});
          const afterMatch =
            JSON.stringify(raw.afterInventory ?? {}) ===
            JSON.stringify(row.afterInventory ?? {});
          if (!beforeMatch || !afterMatch) {
            violations.push({
              code: "RAW_JOURNAL_ROW_MISMATCH",
              citizenId: row.citizenId,
              description: `journalRow seq ${row.seq} inventory observation diverges from rawJournalLines evidence.`,
              severity: "ERROR",
            });
          }
        } else if (row.kind === "action_attempt") {
          if (
            raw.action !== row.action ||
            raw.decisionSource !== row.decisionSource ||
            raw.attemptId !== row.attemptId
          ) {
            violations.push({
              code: "RAW_JOURNAL_ROW_MISMATCH",
              citizenId: row.citizenId,
              description: `journalRow seq ${row.seq} attempt details diverge from rawJournalLines evidence.`,
              severity: "ERROR",
            });
          }
        }
      }
    }
  }

  // QA67-M1: Identity Resolution & Conflict Detection
  // 1. Multiple conflicting start rows in journal
  if (startRows.length > 1) {
    const startShas = new Set(startRows.map((r) => r.sourceSha).filter(Boolean));
    const startRuns = new Set(startRows.map((r) => r.runId).filter(Boolean));
    if (startShas.size > 1) {
      violations.push({
        code: "SOURCE_IDENTITY_CONFLICT",
        description: `Multiple journal start rows contain conflicting sourceSha values: ${Array.from(startShas).join(", ")}`,
        severity: "ERROR",
      });
    }
    if (startRuns.size > 1) {
      violations.push({
        code: "RUN_ID_CONFLICT",
        description: `Multiple journal start rows contain conflicting runId values: ${Array.from(startRuns).join(", ")}`,
        severity: "ERROR",
      });
    }
  }

  // 2. Conflicting experimentIds across rows in the journal
  const journalExpIds = new Set(journalRows.map((r) => r.experimentId).filter(Boolean));
  if (journalExpIds.size > 1) {
    violations.push({
      code: "EXPERIMENT_ID_CONFLICT",
      description: `Journal rows contain conflicting experimentIds mid-stream: ${Array.from(journalExpIds).join(", ")}`,
      severity: "ERROR",
    });
  }

  // 3. Caller sourceSha validation (must be valid 40-hex lowercase)
  if (input.sourceSha !== undefined) {
    if (
      !/^[a-f0-9]{40}$/.test(input.sourceSha) ||
      input.sourceSha === "0000000000000000000000000000000000000000"
    ) {
      violations.push({
        code: "INVALID_SOURCE_SHA",
        description: `Caller sourceSha is invalid (must be 40 lowercase hex characters): '${input.sourceSha}'`,
        severity: "ERROR",
      });
    }
  }

  // 4. Source SHA conflict detection across inputs
  const definedShas = new Map<string, string>();
  if (startRow?.sourceSha && /^[a-f0-9]{40}$/.test(startRow.sourceSha)) {
    definedShas.set("journal start", startRow.sourceSha);
  }
  if (input.manifest?.sourceSha && /^[a-f0-9]{40}$/.test(input.manifest.sourceSha)) {
    definedShas.set("manifest", input.manifest.sourceSha);
  }
  if (
    input.sourceSha &&
    /^[a-f0-9]{40}$/.test(input.sourceSha) &&
    input.sourceSha !== "0000000000000000000000000000000000000000"
  ) {
    definedShas.set("caller", input.sourceSha);
  }
  const uniqueShas = new Set(definedShas.values());
  if (uniqueShas.size > 1) {
    const details = Array.from(definedShas.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    violations.push({
      code: "SOURCE_IDENTITY_CONFLICT",
      description: `Conflicting sourceSha across inputs: ${details}`,
      severity: "ERROR",
    });
  }

  // 5. Experiment ID conflict detection across inputs
  const journalExp = startRow?.experimentId ?? journalRows[0]?.experimentId;
  const definedExps = new Map<string, string>();
  if (journalExp) definedExps.set("journal", journalExp);
  if (input.manifest?.experimentId) definedExps.set("manifest", input.manifest.experimentId);
  if (input.experimentId) definedExps.set("caller", input.experimentId);
  const uniqueExps = new Set(definedExps.values());
  if (uniqueExps.size > 1) {
    const details = Array.from(definedExps.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    violations.push({
      code: "EXPERIMENT_ID_CONFLICT",
      description: `Conflicting experimentId across inputs: ${details}`,
      severity: "ERROR",
    });
  }

  // 6. Run ID conflict detection across inputs
  const definedRuns = new Map<string, string>();
  if (startRow?.runId) definedRuns.set("journal start", startRow.runId);
  if (input.runId) definedRuns.set("caller", input.runId);
  const uniqueRuns = new Set(definedRuns.values());
  if (uniqueRuns.size > 1) {
    const details = Array.from(definedRuns.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    violations.push({
      code: "RUN_ID_CONFLICT",
      description: `Conflicting runId across inputs: ${details}`,
      severity: "ERROR",
    });
  }

  // 7. Citizens / Roster conflict detection
  const manifestRoster = input.manifest
    ? input.manifest.citizens.map((c: { id: string }) => c.id)
    : undefined;
  const startRoster =
    startRow?.citizens && startRow.citizens.length > 0 ? startRow.citizens : undefined;
  const callerRoster = input.citizens && input.citizens.length > 0 ? input.citizens : undefined;

  if (startRoster && callerRoster) {
    const s1 = new Set(startRoster);
    const s2 = new Set(callerRoster);
    if (s1.size !== s2.size || [...s1].some((c) => !s2.has(c))) {
      violations.push({
        code: "ROSTER_CONFLICT",
        description: `Journal start roster ([${startRoster.join(", ")}]) conflicts with caller roster ([${callerRoster.join(", ")}]).`,
        severity: "ERROR",
      });
    }
  }
  if (startRoster && manifestRoster) {
    const s1 = new Set(startRoster);
    const s2 = new Set(manifestRoster);
    if (s1.size !== s2.size || [...s1].some((c) => !s2.has(c))) {
      violations.push({
        code: "ROSTER_CONFLICT",
        description: `Journal start roster ([${startRoster.join(", ")}]) conflicts with manifest roster ([${manifestRoster.join(", ")}]).`,
        severity: "ERROR",
      });
    }
  }
  if (manifestRoster && callerRoster) {
    const s1 = new Set(manifestRoster);
    const s2 = new Set(callerRoster);
    if (s1.size !== s2.size || [...s1].some((c) => !s2.has(c))) {
      violations.push({
        code: "ROSTER_CONFLICT",
        description: `Manifest roster ([${manifestRoster.join(", ")}]) conflicts with caller roster ([${callerRoster.join(", ")}]).`,
        severity: "ERROR",
      });
    }
  }

  // Known citizen IDs set
  const knownCitizenIds: Set<string> | undefined = manifestRoster
    ? new Set(manifestRoster)
    : startRoster
      ? new Set(startRoster)
      : callerRoster
        ? new Set(callerRoster)
        : undefined;

  // Resolve effective identities
  const effectiveSourceSha =
    startRow?.sourceSha ??
    input.manifest?.sourceSha ??
    (input.sourceSha && /^[a-f0-9]{40}$/.test(input.sourceSha) ? input.sourceSha : undefined) ??
    "0000000000000000000000000000000000000000";

  const effectiveExperimentId =
    journalExp ??
    input.manifest?.experimentId ??
    input.experimentId ??
    "unspecified_experiment";

  const effectiveRunId =
    startRow?.runId ??
    input.runId ??
    input.manifest?.experimentId ??
    effectiveExperimentId;

  // QA67-R1: Expected values for attestation verification MUST bind to manifest/journal, NEVER caller alone!
  const expectedSourceShaForAttestation =
    startRow?.sourceSha ??
    input.manifest?.sourceSha ??
    (uniqueShas.size > 1 ? undefined : (input.sourceSha && /^[a-f0-9]{40}$/.test(input.sourceSha) ? input.sourceSha : undefined));

  const expectedExperimentIdForAttestation =
    journalExp ??
    input.manifest?.experimentId ??
    (uniqueExps.size > 1 ? undefined : input.experimentId);

  // 3b. Process Action Records from Journal Rows
  const pendingAttempts = new Map<string, ActionAttemptEvidence>();
  const seenAttemptIds = new Set<string>();
  const actionVerifications: ActionVerificationResult[] = [];
  const citizenLastInventory = new Map<string, Record<string, number>>();

  for (const row of journalRows) {
    if (row.kind === "action_attempt") {
      if (seenAttemptIds.has(row.attemptId)) {
        violations.push({
          code: "DUPLICATE_ATTEMPT_ID",
          citizenId: row.citizenId,
          description: `Duplicate action_attempt ID '${row.attemptId}' recorded more than once; overwriting prior entry. This indicates a recorder bug or tampered log.`,
          severity: "ERROR",
        });
      }
      seenAttemptIds.add(row.attemptId);

      if (knownCitizenIds && !knownCitizenIds.has(row.citizenId)) {
        violations.push({
          code: "PHANTOM_CITIZEN_ACTION",
          citizenId: row.citizenId,
          description: `action_attempt from citizen '${row.citizenId}' who is not registered in the authorized roster.`,
          severity: "ERROR",
        });
      }

      // QA67-M6: refuse model-provenance claims when transport is scripted
      if (startRow?.decisionTransport === "scripted-in-process" && row.decisionSource === "model") {
        violations.push({
          code: "TRANSPORT_SOURCE_CONTRADICTION",
          citizenId: row.citizenId,
          description: `Action attempt '${row.attemptId}' claims decisionSource 'model', but journal start row specifies decisionTransport 'scripted-in-process'.`,
          severity: "ERROR",
        });
      }

      pendingAttempts.set(row.attemptId, {
        citizenId: row.citizenId,
        attemptId: row.attemptId,
        action: row.action,
        decisionSource: row.decisionSource,
        decisionEventId: row.decisionEventId,
        expectedItem: row.expectedItem,
        target: row.target,
        range: row.range,
        originPosition: row.originPosition,
        timestamp: row.at,
      });
    } else if (row.kind === "action_observation") {
      if (knownCitizenIds && !knownCitizenIds.has(row.citizenId)) {
        violations.push({
          code: "PHANTOM_CITIZEN_ACTION",
          citizenId: row.citizenId,
          description: `action_observation from citizen '${row.citizenId}' who is not registered in the authorized roster.`,
          severity: "ERROR",
        });
      }

      // QA67-M7: Per-citizen inventory continuity
      const lastInv = citizenLastInventory.get(row.citizenId);
      if (lastInv !== undefined) {
        const beforeInv = row.beforeInventory ?? {};
        const allKeys = new Set([...Object.keys(lastInv), ...Object.keys(beforeInv)]);
        let match = true;
        for (const k of allKeys) {
          if ((lastInv[k] ?? 0) !== (beforeInv[k] ?? 0)) {
            match = false;
            break;
          }
        }
        if (!match) {
          violations.push({
            code: "INVENTORY_CONTINUITY_DISRUPTION",
            citizenId: row.citizenId,
            description: `Citizen '${row.citizenId}' observation '${row.attemptId}' beforeInventory does not match previous observation afterInventory.`,
            severity: "ERROR",
          });
        }
      }
      citizenLastInventory.set(row.citizenId, { ...(row.afterInventory ?? {}) });

      const attempt = pendingAttempts.get(row.attemptId);
      if (!attempt) {
        violations.push({
          code: "UNMATCHED_ACTION_OBSERVATION",
          citizenId: row.citizenId,
          description: `Action observation references unknown or unattempted action ID '${row.attemptId}'`,
          severity: "ERROR",
        });
        continue;
      }

      pendingAttempts.delete(row.attemptId);

      const observation: ActionObservationEvidence = {
        citizenId: row.citizenId,
        attemptId: row.attemptId,
        successReported: row.successReported,
        verified: row.verified,
        beforeInventory: row.beforeInventory,
        afterInventory: row.afterInventory,
        position: row.position,
        hungerBefore: row.hungerBefore,
        hungerAfter: row.hungerAfter,
        healthBefore: row.healthBefore,
        healthAfter: row.healthAfter,
        worldChanges: row.worldChanges,
        authorizedRecipients: row.authorizedRecipients,
        failureCode: row.failureCode,
        timestamp: row.at,
      };

      const result = verifySingleAction(attempt, observation);
      actionVerifications.push(result);

      if (
        result.status === "CORRUPTED" ||
        (result.status === "UNVERIFIED" && observation.successReported)
      ) {
        violations.push({
          code:
            result.status === "CORRUPTED" ? "CORRUPTED_ACTION_EVIDENCE" : "UNVERIFIED_ACTION_CLAIM",
          citizenId: result.citizenId,
          description:
            result.reasons.join("; ") ||
            `Action '${result.action}' claimed success without verified physical evidence`,
          severity: "ERROR",
        });
      }
    } else if (row.kind === "action_interrupted") {
      const attempt = pendingAttempts.get(row.attemptId);
      if (attempt) {
        pendingAttempts.delete(row.attemptId);
        actionVerifications.push({
          attemptId: row.attemptId,
          citizenId: row.citizenId,
          action: attempt.action,
          decisionEventId: attempt.decisionEventId,
          decisionSource: attempt.decisionSource,
          status: "INTERRUPTED",
          classification: "attempted_action",
          chain: {
            worldEventProven: false,
            legitimatelyObserved: false,
            legitimateBelief: false,
            decisionDocumented: true,
            actionAttempted: true,
            physicalOutcomeVerified: false,
          },
          physicalDeltas: {
            inventoryDelta: {},
            worldChangesCount: 0,
          },
          reasons: [`Action interrupted due to: ${row.cause}`],
        });
      }
    }
  }

  // Any remaining pending attempts were never completed
  for (const [id, attempt] of pendingAttempts) {
    notProven.push({
      code: "INCOMPLETE_ACTION_ATTEMPT",
      citizenId: attempt.citizenId,
      description: `Action attempt '${id}' (${attempt.action}) has no matching observation receipt`,
      missingFields: ["action_observation"],
    });
  }

  // Duration & Tick Audit
  const claimedMinutes = input.manifest?.durationMinutes ?? 0;
  const durationAudit = auditDurationAndTicks({
    claimedDurationMinutes: claimedMinutes,
    journalRows,
    sourceAttestation: input.sourceAttestation,
    experimentId: expectedExperimentIdForAttestation,
    trustedAuthorities: input.trustedAuthorities,
    trustedKeys: input.trustedKeys,
    expectedSourceSha:
      expectedSourceShaForAttestation &&
      expectedSourceShaForAttestation !== "0000000000000000000000000000000000000000"
        ? expectedSourceShaForAttestation
        : undefined,
    rawJournalLines: input.rawJournalLines,
  });

  // Mission 006: Run mode upgraded to real_minecraft ONLY with proven server attestation
  if (
    durationAudit.serverTickProven &&
    durationAudit.sourceAttestationAudit?.proven &&
    durationAudit.durationComplete
  ) {
    mode = "real_minecraft";
  } else if (input.manifest?.paths.runRoot.includes("live")) {
    notProven.push({
      code: "UNPROVEN_PAPER_AUTHENTICITY",
      description:
        "Experiment path or configuration claims live Minecraft execution, but Paper server authenticity and continuous tick progression are not proven",
      missingFields: ["sourceAttestation"],
    });
  }

  // Phase 2: If ticks are simulated (uniform multiples of 60s and no serverGameTick),
  // record it in durationAudit reasons as an informational observation for simulated runs
  const tickRows = journalRows.filter((r) => r.kind === "tick");
  const isSimulatedPattern =
    durationAudit.serverTickCount === 0 &&
    tickRows.length > 1 &&
    tickRows.every((r) => r.kind === "tick" && r.durationMs % 60_000 === 0);
  if (isSimulatedPattern) {
    durationAudit.reasons.push(
      "Duration evidence appears simulated: all tick durationMs values are exact multiples of 60,000ms with no serverGameTick field. " +
        "Genuine Paper server evidence requires serverGameTick to prove uninterrupted world progression.",
    );
  }

  if (!durationAudit.durationComplete && claimedMinutes > 0) {
    violations.push({
      code: "DURATION_EVIDENCE_DEFICIT",
      description: durationAudit.reasons.join("; "),
      severity: "ERROR",
    });
  }

  // 5. Information Boundary Audit
  const communities: Array<{ id: string; memberIds: readonly string[] }> = [];
  if (input.manifest) {
    const rawCommIds = input.manifest.citizens.map((c: { communityId: string }) => c.communityId);
    const commIds: string[] = Array.from(new Set(rawCommIds));
    for (const cId of commIds) {
      communities.push({
        id: cId,
        memberIds: input.manifest.citizens
          .filter((c: { communityId: string }) => c.communityId === cId)
          .map((c: { id: string }) => c.id),
      });
    }
  }

  const directory = buildDirectory(communities);
  const rivalSites = input.manifest?.sites;

  const informationAudit = auditInformationBoundaries({
    events: input.events ?? [],
    deliveries: input.deliveries,
    facts: input.facts,
    directory,
    rivalSites,
    citizenPositionsHistory: input.citizenPositionsHistory,
  });

  for (const v of informationAudit.violations) {
    violations.push({
      code: v.violationType,
      citizenId: v.citizenId,
      description: v.description,
      severity: "ERROR",
    });
  }

  // 6. Inventory Conservation Audit
  const inventoryAudit = auditInventoryConservation({
    manifest: input.manifest,
    actionVerifications,
    citizenFinalInventories: input.finalInventories,
  });

  for (const disc of inventoryAudit.discrepancies) {
    violations.push({
      code: disc.type,
      citizenId: disc.citizenId,
      description: disc.description,
      severity: "ERROR",
    });
  }

  // 7. Calculate Summary and Overall Status
  const verifiedActions = actionVerifications.filter((v) => v.status === "VERIFIED").length;
  const unverifiedActions = actionVerifications.filter((v) => v.status === "UNVERIFIED").length;
  const failedActions = actionVerifications.filter((v) => v.status === "FAILED").length;
  const interruptedActions = actionVerifications.filter((v) => v.status === "INTERRUPTED").length;

  // If live execution is claimed or live path configured, fail closed if unproven
  const claimsLive =
    Boolean(input.manifest?.paths.runRoot.includes("live")) ||
    startRow?.mode === "live" ||
    (input.sourceAttestation !== undefined && input.sourceAttestation.sourceType === "paper_server_attested");
  if (claimsLive && (!durationAudit.sourceAttestationAudit?.proven || mode !== "real_minecraft")) {
    if (!notProven.some((item) => item.code === "UNPROVEN_PAPER_AUTHENTICITY")) {
      notProven.push({
        code: "UNPROVEN_PAPER_AUTHENTICITY",
        description:
          "Experiment claims live Minecraft execution, but Paper server authenticity and continuous tick progression are not proven.",
        missingFields: ["sourceAttestation"],
      });
    }
  }

  let overallStatus: OverallValidationStatus;
  if (violations.length > 0) {
    overallStatus = "VIOLATIONS_DETECTED";
  } else if (notProven.length > 0 || actionVerifications.length === 0 || !hashChainAudit.valid) {
    overallStatus = "NOT_PROVEN";
  } else {
    overallStatus = "VERIFIED";
  }

  const citizenList =
    (startRoster && startRoster.length > 0 ? startRoster : undefined) ??
    (manifestRoster && manifestRoster.length > 0 ? manifestRoster : undefined) ??
    callerRoster ?? [
      ...new Set(actionVerifications.map((v) => v.citizenId)),
    ];

  const report: ValidationReport = {
    version: "1.0.0",
    validatorName: "antigravity-evidence-validator",
    generatedAt: new Date().toISOString(),
    experimentId: effectiveExperimentId,
    sourceSha: effectiveSourceSha,
    mode,
    overallStatus,
    summary: {
      totalAttemptedActions: actionVerifications.length + pendingAttempts.size,
      verifiedActions,
      unverifiedActions,
      failedActions,
      interruptedActions,
      observedFacts: informationAudit.observedFactsCount,
      communicatedClaims: informationAudit.communicatedClaimsCount,
      privacyViolationsCount: informationAudit.violations.length,
      inventoryViolationsCount: inventoryAudit.discrepancies.length,
      hashChainValid: hashChainAudit.valid,
      durationVerified: durationAudit.durationComplete,
      notProvenChecksCount: notProven.length,
    },
    hashChainAudit,
    durationAudit,
    sourceAttestationAudit: durationAudit.sourceAttestationAudit,
    inventoryAudit,
    informationAudit,
    actionVerifications,
    violations,
    notProven,
    redacted: true,
    attribution: {
      runId: effectiveRunId,
      citizens: citizenList,
      communities: communities.map((c) => c.id),
    },
  };

  return redactSensitiveData(report);
}
