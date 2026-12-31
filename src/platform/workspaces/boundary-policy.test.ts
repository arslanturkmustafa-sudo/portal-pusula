// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
}
it("keeps business pages and APIs away from the primary database shortcut", () => {
  const machineBoundaries = new Set(["api/auth/login/route.ts", "api/internal/readiness/route.ts", "api/integrations/bypusula/sync/route.ts"]);
  for (const file of files("src/app").filter((file) => /(?:route|page)\.tsx?$/.test(file))) {
    const route = relative("src/app", file).replaceAll("\\", "/");
    if (machineBoundaries.has(route)) continue;
    const source = readFileSync(file, "utf8");
    expect(source, route).not.toMatch(/getDatabaseProbeEnvironment|createPool|getPlatformDatabasePool|spendingDatabasePool/);
  }
});
