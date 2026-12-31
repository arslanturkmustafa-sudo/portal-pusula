// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleCalendarReadDiagnostics } from "@/platform/google-calendar/client";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(), environment: vi.fn(), getPool: vi.fn(), source: vi.fn(), history: vi.fn(),
  primaryPoolMatches: vi.fn(),
  createClient: vi.fn(), list: vi.fn(), insert: vi.fn(), update: vi.fn(), remove: vi.fn(), plan: vi.fn(), pool: {},
  observer: { current: undefined as ((summary: GoogleCalendarReadDiagnostics) => void) | undefined },
}));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: mocks.environment }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.getPool }));
vi.mock("@/platform/google-calendar/sync-service", () => ({ isGoogleCalendarPrimaryPool: mocks.primaryPoolMatches }));
vi.mock("@/platform/google-calendar/sync-repository", async (original) => ({
  ...await original<typeof import("@/platform/google-calendar/sync-repository")>(), getCalendarSourceSnapshot: mocks.source,
}));
vi.mock("@/platform/google-calendar/diagnostics-repository", async (original) => ({
  ...await original<typeof import("@/platform/google-calendar/diagnostics-repository")>(), getGoogleCalendarDiagnosticsHistory: mocks.history,
}));
vi.mock("@/platform/google-calendar/client", async (original) => ({
  ...await original<typeof import("@/platform/google-calendar/client")>(), createGoogleCalendarClient: mocks.createClient,
}));
vi.mock("@/platform/google-calendar/sync-adapter", async (original) => ({
  ...await original<typeof import("@/platform/google-calendar/sync-adapter")>(), planGoogleCalendarSync: mocks.plan,
}));

import { GoogleCalendarRequestError } from "@/platform/google-calendar/client";
import { GoogleCalendarSyncError } from "@/platform/google-calendar/sync-adapter";
import { calendarSourceSnapshot } from "@/platform/google-calendar/sync-repository";
import { GET } from "./route";

const principal = { accountId: "10000000-0000-4000-8000-000000000001", credentialVersion: 1,
  kind: "account", role: "owner", permissions: [], displayName: "Synthetic owner", email: "synthetic@example.test" };
const environment = { enabled: true, configurationId: "a".repeat(64), calendarId: "private-calendar@example.test",
  serviceAccountEmail: "private-service@example.test", privateKey: "never-return-private-key" };
const snapshot = calendarSourceSnapshot([{ visitId: "20000000-0000-4000-8000-000000000001",
  customerName: "Never return this customer", locationLabel: "Never return this location", startsAtUtc: "2026-11-30T07:30:00Z",
  durationMinutes: 60, resolutionStatus: "planned", sourceActive: true, revision: "private-source-revision" }]);
const summary: GoogleCalendarReadDiagnostics = { pagesRead: 2, receivedEvents: 5, activeEvents: 2,
  cancelledEvents: 3, cancelledWithoutEtagEvents: 1 };
const history = { latest: { status: "retry", attemptCount: 2, maxAttempts: 5,
  createdAtUtc: "2026-11-29T09:00:00.000Z", updatedAtUtc: "2026-11-29T09:05:00.000Z",
  deliveredAtUtc: null, lastErrorCode: "delivery_failed", matchesCurrentSource: true },
  lastSuccessfulAtUtc: "2026-11-28T09:00:00.000Z" };
const emptyCounts = { sourceVisits: null, googleActiveEvents: null, googleCancelledEvents: null,
  googleCancelledWithoutEtagEvents: null, googlePages: null, googleImplicitConfirmedEvents: null,
  googleImplicitOpaqueEvents: null, plannedInsert: null, plannedUpdate: null, plannedDelete: null };
const request = (query = "", signal?: AbortSignal) => new NextRequest(
  `https://portal.example.test/api/settings/calendar/diagnostics${query}`, { signal },
);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.observer.current = undefined;
  mocks.authenticate.mockResolvedValue(principal);
  mocks.environment.mockReturnValue(environment);
  mocks.getPool.mockResolvedValue(mocks.pool);
  mocks.primaryPoolMatches.mockReturnValue(true);
  mocks.source.mockResolvedValue(snapshot);
  mocks.history.mockResolvedValue({ ...history, privateKey: environment.privateKey, sourceHash: snapshot.sourceHash });
  mocks.createClient.mockImplementation(({ observeList }) => {
    mocks.observer.current = observeList;
    return { listEvents: mocks.list, insertEvent: mocks.insert, updateEvent: mocks.update, deleteEvent: mocks.remove };
  });
  mocks.list.mockImplementation(async () => { mocks.observer.current?.(summary); return [{ id: "never-return-google-id", etag: "private-etag" }]; });
  mocks.plan.mockReturnValue([
    { kind: "insert", id: "never-return-planned-id", body: { privateKey: environment.privateKey } },
    { kind: "update", event: { id: "never-return-updated-id" } },
    { kind: "delete", event: { id: "never-return-deleted-id" } },
  ]);
});
afterEach(() => {
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
  vi.useRealTimers();
});

describe("owner-only read-only Google Calendar diagnostic API", () => {
  it.each([
    [null, 401, "unauthorized"],
    [{ ...principal, role: "member" }, 403, "forbidden"],
    [{ ...principal, kind: "legacy" }, 409, "account_setup_required"],
    [{ ...principal, workspace: { code: "other", displayName: "Other" } }, 403, "forbidden"],
  ])("rejects an unauthorized context before reading configuration or data", async (value, status, errorCode) => {
    mocks.authenticate.mockResolvedValue(value);
    const response = await GET(request());
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ status: "error", phase: "configuration", errorCode,
      counts: emptyCounts, history: null, elapsedMs: expect.any(Number) });
    expect(mocks.environment).not.toHaveBeenCalled();
    expect(mocks.getPool).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it("rejects caller-selected configuration without accepting a query payload", async () => {
    const response = await GET(request("?calendarId=private-calendar@example.test"));
    expect(response.status).toBe(400);
    expect((await response.json()).errorCode).toBe("validation_error");
    expect(mocks.environment).not.toHaveBeenCalled();
  });

  it("rejects a mismatched actual pool before source, history, or Google reads", async () => {
    mocks.primaryPoolMatches.mockReturnValueOnce(false);
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: "error", phase: "source", errorCode: "primary_pool_mismatch" });
    expect(mocks.source).not.toHaveBeenCalled();
    expect(mocks.history).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it("returns only allowlisted counts and queue history after a complete read and dry planning", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const body = await response.json();
    expect(body).toEqual({ status: "ready", phase: "planning", errorCode: null, history,
      counts: { sourceVisits: 1, googleActiveEvents: 2, googleCancelledEvents: 3, googleCancelledWithoutEtagEvents: 1,
        googlePages: 2, googleImplicitConfirmedEvents: 1, googleImplicitOpaqueEvents: 1,
        plannedInsert: 1, plannedUpdate: 1, plannedDelete: 1 }, elapsedMs: expect.any(Number) });
    expect(mocks.getPool).toHaveBeenCalledWith(principal);
    expect(mocks.history).toHaveBeenCalledWith(mocks.pool, environment.configurationId, snapshot.sourceHash);
    expect(mocks.list).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(mocks.plan).toHaveBeenCalledWith(snapshot, [{ id: "never-return-google-id", etag: "private-etag" }], {
      workspaceCode: "default", configurationId: environment.configurationId, sourceHash: snapshot.sourceHash,
      sourceCount: 1, hourBucket: expect.any(Number),
    });
    expect(JSON.stringify(body)).not.toMatch(/private-key|private-calendar|private-service|never-return|private-source|private-etag/u);
    expect(JSON.stringify(body)).not.toContain(snapshot.sourceHash);
    expect(JSON.stringify(body)).not.toContain(environment.configurationId);
  });

  it("keeps Google counts unknown until a verified page is observed", async () => {
    const error = new GoogleCalendarRequestError("access_denied", 403);
    error.message = `${environment.privateKey} ${environment.calendarId}`;
    mocks.list.mockRejectedValueOnce(error);
    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ status: "error", phase: "calendar_read", errorCode: "access_denied", providerStatus: 403,
      counts: { ...emptyCounts, sourceVisits: 1 }, history });
    expect(mocks.plan).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain(environment.privateKey);
  });

  it("retains verified partial-page counts on a malformed destination response without planning", async () => {
    mocks.list.mockImplementationOnce(async () => { mocks.observer.current?.(summary); throw new GoogleCalendarRequestError("invalid_response"); });
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ phase: "calendar_read", errorCode: "invalid_response",
      counts: { googleActiveEvents: 2, googleCancelledEvents: 3, googleCancelledWithoutEtagEvents: 1, googlePages: 2,
        googleImplicitConfirmedEvents: null, googleImplicitOpaqueEvents: null, plannedInsert: null } });
    expect(mocks.plan).not.toHaveBeenCalled();
  });

  it("counts only omitted defaults after the complete parsed listing, including when planning fails", async () => {
    mocks.list.mockImplementationOnce(async () => {
      mocks.observer.current?.({ pagesRead: 1, receivedEvents: 4, activeEvents: 4,
        cancelledEvents: 0, cancelledWithoutEtagEvents: 0 });
      return [
        { id: "private-event-1", etag: '"one"' },
        { id: "private-event-2", etag: '"two"', status: "confirmed" },
        { id: "private-event-3", etag: '"three"', transparency: "opaque" },
        { id: "private-event-4", etag: '"four"', status: "tentative", transparency: "transparent" },
      ];
    });
    mocks.plan.mockImplementationOnce(() => { throw new GoogleCalendarSyncError("duplicate_visit"); });
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ status: "error", phase: "planning", errorCode: "duplicate_visit",
      counts: { googleImplicitConfirmedEvents: 2, googleImplicitOpaqueEvents: 2, plannedInsert: null } });
    expect(JSON.stringify(body)).not.toContain("private-event-");
  });

  it("rejects observer metadata beyond the client's ten-page bound", async () => {
    mocks.list.mockImplementationOnce(async () => { mocks.observer.current?.({ ...summary, pagesRead: 11 }); return []; });
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ status: "error", phase: "calendar_read", errorCode: "invalid_response",
      counts: { googlePages: null, googleActiveEvents: null } });
    expect(mocks.plan).not.toHaveBeenCalled();
  });

  it("does not serialize unexpected provider errors or arbitrary error code/status fields", async () => {
    mocks.list.mockRejectedValueOnce(Object.assign(new GoogleCalendarRequestError("unavailable"), {
      code: environment.calendarId, status: "never-return-secret-status", message: environment.privateKey,
    }));
    const body = await (await GET(request())).json();
    expect(body.errorCode).toBe("calendar_read_failed");
    expect(body).not.toHaveProperty("providerStatus");
    expect(JSON.stringify(body)).not.toContain(environment.privateKey);
    expect(JSON.stringify(body)).not.toContain(environment.calendarId);
    mocks.list.mockRejectedValueOnce(new Error(`never-return-stack ${environment.privateKey}`));
    expect((await (await GET(request())).json()).errorCode).toBe("calendar_read_failed");
  });

  it("reports a safe planning guard reason without returning events or proposed mutation bodies", async () => {
    mocks.plan.mockImplementationOnce(() => { throw new GoogleCalendarSyncError("duplicate_visit"); });
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ status: "error", phase: "planning", errorCode: "duplicate_visit", history });
    expect(body.counts.plannedInsert).toBeNull();
    expect(JSON.stringify(body)).not.toContain("never-return");
  });

  it("stops at disabled/invalid configuration and at source/history failures", async () => {
    mocks.environment.mockReturnValueOnce({ enabled: false });
    expect((await (await GET(request())).json()).errorCode).toBe("configuration_disabled");
    mocks.environment.mockImplementationOnce(() => { throw new Error(environment.privateKey); });
    expect((await (await GET(request())).json()).errorCode).toBe("configuration_invalid");
    expect(mocks.getPool).not.toHaveBeenCalled();
    mocks.source.mockRejectedValueOnce(new Error("private database response"));
    expect((await (await GET(request())).json()).errorCode).toBe("source_unavailable");
    mocks.history.mockRejectedValueOnce(new Error("private queue response"));
    expect((await (await GET(request())).json()).errorCode).toBe("queue_history_unavailable");
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it("propagates a request abort to the in-flight list operation", async () => {
    const controller = new AbortController();
    mocks.list.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = GET(request("", controller.signal));
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled());
    controller.abort();
    const body = await (await pending).json();
    expect(body.errorCode).toBe("request_aborted");
    expect(mocks.list.mock.calls[0][0].aborted).toBe(true);
    expect(mocks.plan).not.toHaveBeenCalled();
  });

  it.each(["authentication", "source", "calendar_read"])("applies the absolute 10-second deadline during %s", async (stall) => {
    vi.useFakeTimers();
    if (stall === "authentication") mocks.authenticate.mockImplementationOnce(() => new Promise(() => undefined));
    if (stall === "source") mocks.source.mockImplementationOnce(() => new Promise(() => undefined));
    if (stall === "calendar_read") mocks.list.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = GET(request());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ status: "error", errorCode: "timeout", elapsedMs: 10_000,
      phase: stall === "authentication" ? "configuration" : stall });
    expect(mocks.plan).not.toHaveBeenCalled();
  });
});
