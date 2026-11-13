import { createHash } from "node:crypto";
import type { HashChainAudit } from "./types.js";

export function verifyHashChain(lines: readonly string[]): HashChainAudit {
  if (lines.length === 0) {
    return {
      valid: false,
      totalRows: 0,
      error: "Hash chain is empty (no records to verify)",
    };
  }

  let priorHash = "";

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!.trim();
    if (!rawLine) continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return {
        valid: false,
        totalRows: lines.length,
        brokenSeq: i + 1,
        error: `Row ${i + 1} contains invalid JSON`,
      };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, totalRows: lines.length, brokenSeq: i + 1, error: "Journal row must be an object" };
    }
    const expectedSeq = i + 1;
    if (parsed.seq !== expectedSeq) {
      return {
        valid: false,
        totalRows: lines.length,
        brokenSeq: expectedSeq,
        error: `Row ${expectedSeq} sequence mismatch`,
      };
    }

    if (parsed.previousHash !== priorHash) {
      return {
        valid: false,
        totalRows: lines.length,
        brokenSeq: expectedSeq,
        error: `Row ${expectedSeq} previousHash mismatch`,
      };
    }

    const { hash, ...withoutHash } = parsed;
    let computedHash: string;
    try {
      computedHash = createHash("sha256").update(JSON.stringify(withoutHash)).digest("hex");
    } catch {
      return { valid: false, totalRows: lines.length, brokenSeq: expectedSeq, error: "Hash-chain row exceeds serialization resource limit" };
    }

    if (hash !== computedHash) {
      return {
        valid: false,
        totalRows: lines.length,
        brokenSeq: expectedSeq,
        error: `Row ${expectedSeq} hash tampering detected: recorded '${typeof hash === 'string' ? hash : '[invalid hash]'}' != computed '${computedHash}'`,
      };
    }

    priorHash = computedHash;
  }

  return {
    valid: true,
    totalRows: lines.length,
  };
}
