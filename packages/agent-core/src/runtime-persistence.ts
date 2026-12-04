import { createJsonFileCitizenSessionStore } from "@civ/cognition/routing";
import { inspectContainedPath, inspectContainedSqlite, openContainedRuntimeStore } from "./contained-runtime-store.js";
import { requireRuntimeContainment, type RuntimeContainmentAttestation } from "./runtime-containment.js";
import { RuntimeLaunchRefusedError } from "./runtime-launch-policy.js";

const databaseName = "civilization.sqlite";
const routingName = "routing/citizens.json";
const routingSiblings = [".tmp", ".marker.tmp", ".approvals.json", ".approvals.json.lock", ".approvals.json.tmp"];

/** Resolve the fixed runtime layout independently of cwd, dotenv and caller-supplied file roots. */
export function inspectRuntimePersistenceLayout(root: string, configuredDatabase?: string) {
  const database = inspectContainedSqlite(root, databaseName);
  if (configuredDatabase !== undefined && configuredDatabase !== database && configuredDatabase !== databaseName) {
    throw new RuntimeLaunchRefusedError("DATABASE_PATH conflicts with the contained runtime layout");
  }
  const routing = inspectContainedPath(root, routingName, "file");
  for (const suffix of routingSiblings) inspectContainedPath(root, routingName + suffix, "file");
  return Object.freeze({
    database,
    routing,
    sessions: inspectContainedPath(root, "sessions", "directory"),
    logs: inspectContainedPath(root, "logs", "directory"),
    evidence: inspectContainedPath(root, "evidence", "directory"),
  });
}

/** Used by a future contained composition root. Constructing this does not authorize a live launch. */
export function openContainedRuntimePersistence(
  attestation: RuntimeContainmentAttestation,
  configuredDatabase?: string,
) {
  const root = requireRuntimeContainment(attestation);
  const paths = inspectRuntimePersistenceLayout(root, configuredDatabase);
  const routingStore = createJsonFileCitizenSessionStore(paths.routing);
  const store = openContainedRuntimeStore(databaseName, attestation);
  return { paths, store, routingStore };
}
