// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), environment: vi.fn(), status: vi.fn(), getPool: vi.fn(), pool: {} }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: mocks.environment }));
vi.mock("@/platform/google-calendar/sync-service", () => ({ getGoogleCalendarSyncStatus: mocks.status }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.getPool }));

import { GET } from "./route";

const principal = {
  accountId: "10000000-0000-4000-8000-000000000001", credentialVersion: 2,
  displayName: "Sahip", email: "owner@example.test", kind: "account", role: "owner",
  permissions: [], passwordChangedAtUtc: "2026-11-14 07:00:00.000000",
};
const environment = {
  enabled: true, calendarId: "private-calendar@example.test", serviceAccountEmail: "private-service@example.test",
  privateKey: "private-key-secret", configurationId: "current-configuration",
};

function request(query = "") {
  return new NextRequest(`https://portal.example.test/api/settings/calendar${query}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authenticate.mockResolvedValue(principal);
  mocks.environment.mockReturnValue(environment);
  mocks.getPool.mockResolvedValue(mocks.pool);
  mocks.status.mockResolvedValue({ status: "pending", lastSyncedAtUtc: null });
});

describe("primary owner calendar status API", () => {
  it.each([
    [null, 401],
    [{ ...principal, role: "member" }, 403],
    [{ ...principal, kind: "legacy" }, 409],
    [{ ...principal, workspace: { code: "other", displayName: "Diğer" } }, 403],
  ])("rejects an unauthorized principal before reading configuration or sync metadata", async (value, status) => {
    mocks.authenticate.mockResolvedValue(value);
    expect((await GET(request())).status).toBe(status);
    expect(mocks.environment).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it("rejects caller-selected calendar or workspace query parameters", async () => {
    expect((await GET(request("?calendarId=other"))).status).toBe(400);
    expect(mocks.environment).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it("returns a disabled state without reading the outbox", async () => {
    mocks.environment.mockReturnValue({ enabled: false });
    const response = await GET(request());
    expect(await response.json()).toEqual({ status: "disabled", lastSyncedAtUtc: null });
    expect(mocks.getPool).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it("reports incomplete server setup without exposing its configuration failure", async () => {
    mocks.environment.mockImplementation(() => { throw new Error(environment.privateKey); });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "setup_required", lastSyncedAtUtc: null });
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it.each(["pending", "synced", "retrying", "attention"])("returns only %s health metadata for the current primary configuration", async (status) => {
    const view = { status, lastSyncedAtUtc: "2026-11-14T12:00:00.000Z" };
    mocks.status.mockResolvedValue({ ...view, ...environment });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(view);
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(mocks.getPool).toHaveBeenCalledWith(principal);
    expect(mocks.status).toHaveBeenCalledWith(mocks.pool, environment.configurationId);
  });

  it("fails safely when the outbox status cannot be read", async () => {
    mocks.status.mockRejectedValue(new Error(`${environment.privateKey} ${environment.calendarId}`));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "service_unavailable" });
  });

  it("rejects malformed status metadata instead of returning misleading success", async () => {
    mocks.status.mockResolvedValue({ status: "synced", lastSyncedAtUtc: "not-a-time", calendarId: environment.calendarId });
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "service_unavailable" });
  });
});
