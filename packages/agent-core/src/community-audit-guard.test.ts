/** SEC-001: membership has one writer. Anything else calling the store's community mutators fails here. */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist"].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("community membership writers", () => {
  it("are only community-config.ts", () => {
    const callers = ["apps", "packages", "scripts"]
      .flatMap((dir) => sources(join(root, dir)))
      .filter((path) =>
        /\.(upsertCommunity|addCommunityMember|removeCommunityMember|confirmCommunityMember)\(/.test(
          readFileSync(path, "utf8"),
        ),
      )
      .map((path) => relative(root, path).replaceAll("\\", "/"));
    expect(callers).toEqual(["packages/agent-core/src/community-config.ts"]);
  });
});
