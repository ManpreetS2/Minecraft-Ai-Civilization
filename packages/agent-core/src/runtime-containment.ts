import { RuntimeLaunchRefusedError } from "./runtime-launch-policy.js";

declare const attestationBrand: unique symbol;

/** Process-local capability. Launcher diagnostics are never deserialized as this type. */
export type RuntimeContainmentAttestation = { readonly [attestationBrand]: true };

type VerifiedBoundary = {
  readonly dataRoot: string;
  readonly pid: number;
  /** Rechecks kernel launch and root identity before each persistence factory opens. */
  readonly assertCurrent: () => void;
};

const verifiedBoundaries = new WeakMap<RuntimeContainmentAttestation, VerifiedBoundary>();

/**
 * Reserved entry point for the reviewed Windows runtime verifier.
 * The Windows bridge must verify the current process token, Low IL, launch identity,
 * the root's native identity and DACL, and the launcher-owned negative controls.
 * Neither a launcher report nor an injectable "probe passed" callback is admission evidence.
 */
export function verifyContainedRuntime(dataRoot: string): RuntimeContainmentAttestation {
  if (process.platform !== "win32") {
    throw new RuntimeLaunchRefusedError("Runtime containment requires a verified native Windows process");
  }
  if (!dataRoot) throw new RuntimeLaunchRefusedError("A data root is required for runtime containment");
  throw new RuntimeLaunchRefusedError("The reviewed native Windows containment verifier is not installed");
}

export function requireRuntimeContainment(attestation: RuntimeContainmentAttestation): string {
  const boundary = verifiedBoundaries.get(attestation);
  if (!boundary || boundary.pid !== process.pid) {
    throw new RuntimeLaunchRefusedError("No verified containment for this process and launch");
  }
  boundary.assertCurrent();
  return boundary.dataRoot;
}
