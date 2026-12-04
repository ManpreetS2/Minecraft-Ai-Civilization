import { lstatSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { requireRuntimeContainment, type RuntimeContainmentAttestation } from "./runtime-containment.js";
import { RuntimeLaunchRefusedError } from "./runtime-launch-policy.js";
import { CivilizationStore } from "./store.js";

function refuse(detail: string): never {
  throw new RuntimeLaunchRefusedError(detail);
}

function observedPath(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Portable preflight only. The native boundary must enforce each subsequent open. */
export function inspectContainedPath(root: string, name: string, kind: "file" | "directory"): string {
  const volume = parse(root).root;
  if (!volume || root !== resolve(root) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]$/.test(volume))) {
    refuse("Expected an absolute canonical local data root");
  }
  const pieces = name.split("/");
  if (pieces.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part) || part.endsWith(".") ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    refuse("Persistence paths must use ordinary root-relative names");
  }

  let current = volume;
  for (const part of root.slice(volume.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const stat = observedPath(current);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) refuse("Data root has an unsafe ancestor");
  }
  if (root === volume) refuse("A volume root cannot be a runtime data root");

  for (const [index, part] of pieces.entries()) {
    current = join(current, part);
    const stat = observedPath(current);
    if (!stat) continue;
    const finalFile = index === pieces.length - 1 && kind === "file";
    if (stat.isSymbolicLink() || (finalFile ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      refuse("Persistence path has an unsafe file, directory, or link");
    }
  }
  return current;
}

export function inspectContainedSqlite(root: string, name: string): string {
  const database = inspectContainedPath(root, name, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) inspectContainedPath(root, name + suffix, "file");
  return database;
}

/** An in-process attestation is required before the real SQLite constructor runs. */
export function openContainedRuntimeStore(name: string, attestation: RuntimeContainmentAttestation): CivilizationStore {
  const root = requireRuntimeContainment(attestation);
  return new CivilizationStore(inspectContainedSqlite(root, name));
}
