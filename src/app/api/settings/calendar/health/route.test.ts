// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), environment: vi.fn(), status: vi.fn(), getPool: vi.fn(), pool: {} }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: mocks.environment }));
vi.mock("@/platform/google-calendar/health-monitor", () => ({ getCalendarHealthMonitorStatus: mocks.status }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.getPool }));
import { GET } from "./route";

const principal = { accountId: "10000000-0000-4000-8000-000000000001", credentialVersion: 2,
  displayName: "Sahip", email: "owner@example.test", kind: "account", role: "owner", permissions: [] };
const view = { state: "healthy", lastCheckedAtUtc: "2026-11-29T12:00:00.000Z",
  lastVerifiedAtUtc: "2026-11-29T11:30:00.000Z", eligibleDeviceCount: 1, warningQueued: 0, recoveryQueued: 0 };
const request = (query = "") => new NextRequest(`https://portal.example.test/api/settings/calendar/health${query}`);
beforeEach(() => {
  vi.resetAllMocks(); mocks.authenticate.mockResolvedValue(principal);
  mocks.environment.mockReturnValue({ enabled: true, configurationId: "a".repeat(64) });
  mocks.getPool.mockResolvedValue(mocks.pool); mocks.status.mockResolvedValue(view);
});
describe("calendar alert monitor owner view", () => {
  it.each([[null, 401], [{ ...principal, role: "member" }, 403], [{ ...principal, kind: "legacy" }, 409],
    [{ ...principal, workspace: { code: "other", displayName: "Diğer" } }, 403]])("enforces the primary account owner boundary", async (value, status) => {
    mocks.authenticate.mockResolvedValue(value);
    expect((await GET(request())).status).toBe(status);
    expect(mocks.environment).not.toHaveBeenCalled(); expect(mocks.status).not.toHaveBeenCalled();
  });
  it("rejects caller-selected configuration or device parameters", async () => {
    expect((await GET(request("?deviceId=other"))).status).toBe(400);
    expect(mocks.environment).not.toHaveBeenCalled();
  });
  it("returns safe metadata scoped to the requesting account without exposing internal fields", async () => {
    mocks.status.mockResolvedValue({ ...view, configurationId: "internal", endpoint: "private", privateKey: "never" });
    const response = await GET(request());
    expect(await response.json()).toEqual({ status: "ready", ...view });
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.status).toHaveBeenCalledWith(mocks.pool, "a".repeat(64),
      { userAccountId: principal.accountId, credentialVersion: 2 });
  });
  it.each([false, true])("does not inspect device state for disabled or malformed configuration", async malformed => {
    if (malformed) mocks.environment.mockImplementation(() => { throw new Error("private configuration"); });
    else mocks.environment.mockReturnValue({ enabled: false });
    const response = await GET(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: malformed ? "setup_required" : "disabled" });
    expect(mocks.getPool).not.toHaveBeenCalled(); expect(mocks.status).not.toHaveBeenCalled();
  });
  it("fails closed on malformed health metadata or a repository failure", async () => {
    mocks.status.mockResolvedValue({ ...view, lastCheckedAtUtc: "invalid" });
    expect(await (await GET(request())).json()).toEqual({ status: "service_unavailable" });
    mocks.status.mockRejectedValue(new Error("private SQL"));
    expect((await GET(request())).status).toBe(503);
  });
});
