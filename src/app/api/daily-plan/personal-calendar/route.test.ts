// @vitest-environment node

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  authenticateAdminRequest: vi.fn(), getPersonalCalendarVisits: vi.fn(),
  getWorkspaceDatabasePool: vi.fn(), logError: vi.fn(), pool: {},
}));

vi.mock("@/platform/auth/server-auth", () => ({ authenticateAdminRequest: mocks.authenticateAdminRequest }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.getWorkspaceDatabasePool }));
vi.mock("@/platform/logging/logger", () => ({ requestLogger: () => ({ error: mocks.logError }) }));
vi.mock("@/features/daily-plan/personal-calendar-service", async (original) => ({
  ...await original<typeof import("@/features/daily-plan/personal-calendar-service")>(),
  getPersonalCalendarVisits: mocks.getPersonalCalendarVisits,
}));

import { GET } from "./route";

const principal = { role: "owner", kind: "account", workspace: { code: "tenant-two", displayName: "İkinci işletme" } };
const correlationId = "70000000-0000-4000-8000-000000000001";
const request = (query = "?date=2026-11-14&view=month") => new NextRequest(
  `https://portal.example.test/api/daily-plan/personal-calendar${query}`,
  { headers: { "x-correlation-id": correlationId } },
);

describe("personal calendar download API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateAdminRequest.mockResolvedValue(principal);
    mocks.getWorkspaceDatabasePool.mockResolvedValue(mocks.pool);
    mocks.getPersonalCalendarVisits.mockResolvedValue([{
      createdAtUtc: "2026-11-01 10:00:00.000000", customerName: "Atlas Makina",
      durationMinutes: 60, locationLabel: "Merkez", resolutionStatus: "planned",
      startsAtUtc: "2026-11-14 07:30:00.000000", updatedAtUtc: "2026-11-13 12:00:00.000000",
      visitId: "30000000-0000-4000-8000-000000000001",
    }]);
  });

  it("exports personal timed reminders from the authenticated owner's own workspace", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("x-correlation-id")).toBe(correlationId);
    const body = (await response.text()).replaceAll("\r\n ", "");
    expect(body).toContain("UID:visit-tenant-two-");
    expect(body).toContain("DTSTART:20261114T073000Z");
    expect(body).toContain("TRIGGER:-PT60M");
    expect(mocks.getWorkspaceDatabasePool).toHaveBeenCalledWith(principal);
    expect(mocks.getPersonalCalendarVisits).toHaveBeenCalledWith(mocks.pool, { date: "2026-11-14", view: "month" });
  });

  it("blocks missing sessions and non-owner access before any database read", async () => {
    mocks.authenticateAdminRequest.mockResolvedValueOnce(null);
    expect((await GET(request())).status).toBe(401);
    mocks.authenticateAdminRequest.mockResolvedValueOnce({ ...principal, role: "member" });
    expect((await GET(request())).status).toBe(403);
    expect(mocks.getWorkspaceDatabasePool).not.toHaveBeenCalled();
    expect(mocks.getPersonalCalendarVisits).not.toHaveBeenCalled();
  });

  it("rejects ambiguous, invalid, and cross-workspace query parameters", async () => {
    for (const query of ["?date=2026-02-30", "?date=2026-11-14&date=2026-11-15",
      "?date=2026-11-14&view=year", "?date=2026-11-14&workspace=default", "?date=2026-11-14&customerId=invalid"]) {
      expect((await GET(request(query))).status, query).toBe(400);
    }
    expect(mocks.getWorkspaceDatabasePool).not.toHaveBeenCalled();
  });

  it("preserves validated customer/location filters without exposing database failures", async () => {
    const customerId = "10000000-0000-4000-8000-000000000001";
    const response = await GET(request(`?date=2026-11-14&customerId=${customerId}&location=Merkez`));
    expect(response.status).toBe(200);
    expect(mocks.getPersonalCalendarVisits).toHaveBeenCalledWith(mocks.pool,
      { date: "2026-11-14", view: "day", customerId, location: "Merkez" });
    mocks.getPersonalCalendarVisits.mockRejectedValueOnce(new Error("sensitive database credentials"));
    const failed = await GET(request());
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe('{"status":"service_unavailable"}');
    expect(mocks.logError).toHaveBeenCalledWith({
      event: "daily_plan.personal_calendar_failed", pathname: "/api/daily-plan/personal-calendar",
    }, "Personal calendar export failed.");
  });
});
