import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type SourceProvenance = {
  sourceSha: string;
  isGitVerified: boolean;
  dirty: boolean;
  provenance: "git_verified" | "git_dirty" | "env_override_unverified" | "unknown";
};

export function resolveSourceProvenance(): SourceProvenance {
  try {
    const moduleRoot = realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: moduleRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const topLevel = git("rev-parse", "--show-toplevel");
    if (realpathSync(topLevel) !== moduleRoot) throw new Error("Foreign working tree");
    const pkg = JSON.parse(readFileSync(join(moduleRoot, "package.json"), "utf8"));
    if (pkg.name !== "minecraft-ai-civilization") throw new Error("Foreign git repo");
    const gitSha = git("rev-parse", "--verify", "HEAD^{commit}");
    if (isCommitSha(gitSha)) {
      const statusOutput = git("--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal");
      const dirty = statusOutput.length > 0;
      if (process.env.SOURCE_SHA && process.env.SOURCE_SHA !== gitSha) {
        // Disclose that SOURCE_SHA is an unverified override
        return {
          sourceSha: gitSha,
          isGitVerified: false,
          dirty,
          provenance: "env_override_unverified",
        };
      }
      return {
        sourceSha: gitSha,
        isGitVerified: !dirty,
        dirty,
        provenance: dirty ? "git_dirty" : "git_verified",
      };
    }
  } catch {
    // git unavailable or not a repository — report unverifiable identity below
  }

  if (isCommitSha(process.env.SOURCE_SHA)) {
    return {
      sourceSha: process.env.SOURCE_SHA,
      isGitVerified: false,
      dirty: false,
      provenance: "env_override_unverified",
    };
  }

  return {
    sourceSha: "unknown",
    isGitVerified: false,
    dirty: false,
    provenance: "unknown",
  };
}

function isCommitSha(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{40}$/.test(value) && !/^0{40}$/.test(value);
}
