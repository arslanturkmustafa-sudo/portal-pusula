// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), resolve: vi.fn(), codes: vi.fn(), primaryStatus: 202 }));
vi.mock("@/platform/config/cron-env", () => ({ getCronEnvironment: () => ({}) }));
vi.mock("@/platform/config/readiness-env", () => ({ getDatabaseProbeEnvironment: () => ({ DB_NAME: "primary" }) }));
vi.mock("@/platform/database/mysql-platform", () => ({ getPlatformDatabasePool: () => ({}) }));
vi.mock("@/platform/jobs", () => ({ dispatchPlatformWork: () => undefined }));
vi.mock("@/platform/cron/cron-dispatch-gate-repository", () => ({ acquireCronDispatchPermit: () => undefined }));
vi.mock("@/platform/workspaces/registry", () => ({ activeWorkspaceCodes: mocks.codes, resolveWorkspace: mocks.resolve, workspacesEnabled: () => true }));
vi.mock("@/platform/cron/configured-cron-dispatch-core", () => ({
  createConfiguredCronDispatchHandler: (dependencies: { getDatabaseEnvironment: () => { DB_NAME: string } }) => async () => {
    const name = dependencies.getDatabaseEnvironment().DB_NAME;
    mocks.dispatch(name);
    return new Response(null, { status: name === "primary" ? mocks.primaryStatus : 202 });
  },
}));
import { configuredCronDispatchHandler } from "./configured-cron-dispatch";
beforeEach(() => {
  vi.clearAllMocks(); mocks.primaryStatus = 202;
  mocks.codes.mockResolvedValue(["default", "alpha", "bravo"]);
  mocks.resolve.mockImplementation(async (code: string) => ({ database: { DB_NAME: code } }));
});
it("never enumerates tenants for an unauthorized machine request", async () => {
  mocks.primaryStatus = 404;
  expect((await configuredCronDispatchHandler(new Request("https://example.invalid/api/internal/cron/dispatch"))).status).toBe(404);
  expect(mocks.codes).not.toHaveBeenCalled();
});
it("dispatches all active databases independently", async () => {
  expect((await configuredCronDispatchHandler(new Request("https://example.invalid/api/internal/cron/dispatch"))).status).toBe(202);
  expect(mocks.dispatch.mock.calls.map(([name]) => name)).toEqual(["primary", "alpha", "bravo"]);
});
it("continues other tenants and returns retryable failure for one inaccessible database", async () => {
  mocks.resolve.mockImplementation(async (code: string) => { if (code === "alpha") throw new Error(); return { database: { DB_NAME: code } }; });
  expect((await configuredCronDispatchHandler(new Request("https://example.invalid/api/internal/cron/dispatch"))).status).toBe(503);
  expect(mocks.dispatch).toHaveBeenCalledWith("bravo");
});
