import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  validRevocation,
  type BudgetRevocationRecord,
  type PaidRequestApproval,
} from "./paid-request-gate.js";

export type ApprovalState = {
  runId: string;
  ownerApprovalReference: string;
  maxRequests: number;
  requestsTaken: number;
  revocation?: BudgetRevocationRecord;
};
export function approvalKey(
  approval: Pick<PaidRequestApproval, "runId" | "ownerApprovalReference">,
): string {
  return JSON.stringify([approval.runId, approval.ownerApprovalReference]);
}
function validState(state: ApprovalState): boolean {
  return (
    !!state &&
    typeof state === "object" &&
    !Array.isArray(state) &&
    typeof state.runId === "string" &&
    !!state.runId.trim() &&
    typeof state.ownerApprovalReference === "string" &&
    !!state.ownerApprovalReference.trim() &&
    Number.isSafeInteger(state.maxRequests) &&
    state.maxRequests > 0 &&
    Number.isSafeInteger(state.requestsTaken) &&
    state.requestsTaken >= 0 &&
    (state.revocation === undefined || validRevocation(state.revocation))
  );
}
/** Separate authorization history survives loss of the main accounting envelope. A stranded lock refuses, never resets. */
export function approvalJournal(
  file: string,
  ensureAccountingFile: (approval: PaidRequestApproval) => void,
) {
  const read = (): Record<string, ApprovalState> => {
    if (!existsSync(file)) return {};
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Malformed approval journal");
    for (const [key, state] of Object.entries(value)) {
      if (!validState(state as ApprovalState) || approvalKey(state as ApprovalState) !== key)
        throw new Error("Malformed approval state");
    }
    return value as Record<string, ApprovalState>;
  };
  const locked = <T>(fn: () => T): T => {
    mkdirSync(dirname(file), { recursive: true });
    const lock = `${file}.lock`;
    const fd = openSync(lock, "wx", 0o600);
    try {
      return fn();
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  };
  const mutate = <T>(
    approval: PaidRequestApproval,
    fn: (all: Record<string, ApprovalState>) => T,
  ): T =>
    locked(() => {
      const all = read();
      const result = fn(all);
      const temp = `${file}.tmp`;
      const dest = openSync(temp, "w", 0o600);
      try {
        writeFileSync(dest, JSON.stringify(all));
        fsyncSync(dest);
      } finally {
        closeSync(dest);
      }
      renameSync(temp, file);
      ensureAccountingFile(approval);
      return result;
    });
  return {
    exists: () => existsSync(file),
    transaction: locked,
    read: (approval: PaidRequestApproval) => {
      const all = read();
      const key = approvalKey(approval);
      for (const [other, state] of Object.entries(all)) {
        if (
          other !== key &&
          state.revocation &&
          (state.runId === approval.runId ||
            state.ownerApprovalReference === approval.ownerApprovalReference)
        ) {
          throw new Error("A revoked run or approval cannot be reused");
        }
      }
      return all[key];
    },
    claim: (approval: PaidRequestApproval) =>
      mutate(approval, (all) => {
        const key = approvalKey(approval);
        const state = all[key] ?? {
          runId: approval.runId,
          ownerApprovalReference: approval.ownerApprovalReference,
          maxRequests: approval.maxRequests,
          requestsTaken: 0,
        };
        state.maxRequests = Math.min(state.maxRequests, approval.maxRequests);
        if (state.revocation) throw new Error("Owner approval revoked");
        if (state.requestsTaken >= state.maxRequests)
          throw new Error("Approved request ceiling used up");
        state.requestsTaken++;
        all[key] = state;
        return { ...state };
      }),
    revoke: (approval: PaidRequestApproval, record: BudgetRevocationRecord) =>
      mutate(approval, (all) => {
        const key = approvalKey(approval);
        const state = all[key] ?? {
          runId: approval.runId,
          ownerApprovalReference: approval.ownerApprovalReference,
          maxRequests: approval.maxRequests,
          requestsTaken: 0,
        };
        state.revocation ??= { ...record };
        all[key] = state;
        return { ...state.revocation };
      }),
  };
}
