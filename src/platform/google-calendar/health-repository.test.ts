// @vitest-environment node
import type { PoolConnection } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE,
  googleCalendarHealthStateSchema, lockGoogleCalendarHealthState, readGoogleCalendarVerified,
  readLatestKnownCalendarConfiguration, storeCalendarHealthAccepted, storeGoogleCalendarVerified } from "./health-repository";

const configurationId = "a".repeat(64);
const now = new Date("2026-11-29T12:00:00.000Z");
const verified = { configurationId, sourceHash: "b".repeat(64), verifiedAtUtc: now.toISOString() };
const state = { configurationId, phase: "healthy" as const, incidentId: null, openedAtUtc: null,
  firstSeenAtUtc: "2026-11-29T10:00:00.000Z", lastTransitionAtUtc: "2026-11-29T10:00:00.000Z",
  lastCheckedAtUtc: "2026-11-29T11:00:00.000Z", activeDevices: 0 };
function database(row: Record<string, unknown>) {
  const execute = vi.fn(async (sql: string) => sql.startsWith("SELECT") ? [[row]] : [{ affectedRows: 1 }]);
  return { execute, connection: { execute } as unknown as PoolConnection };
}

describe("Calendar health terminal receipt boundaries", () => {
  it("keeps bootstrap firstSeen while locking the unique terminal state instead of enqueueing a job", async () => {
    const test = database({ event_type: GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, schema_version: 1, status: "delivered", payload: JSON.stringify(state) });
    expect(await lockGoogleCalendarHealthState(test.connection, configurationId, now)).toEqual(state);
    expect(test.execute.mock.calls[0][0]).toContain("'delivered', 0, 1");
    expect(test.execute.mock.calls[0][0]).toContain("ON DUPLICATE KEY UPDATE id = id");
    expect(test.execute.mock.calls[1][0]).toContain("FOR UPDATE");
  });
  it("refuses to relabel an arbitrary pending job as a successful verification", async () => {
    const test = database({ event_type: GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, schema_version: 1, status: "pending", payload: verified });
    await expect(storeGoogleCalendarVerified(test.connection, verified, now)).rejects.toThrow("receipt is invalid");
    expect(test.execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE"))).toBe(false);
  });
  it("does not overwrite a newer verified receipt with a delayed older completion", async () => {
    const test = database({ event_type: GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, schema_version: 1, status: "delivered",
      payload: { ...verified, verifiedAtUtc: "2026-11-29T12:01:00.000Z" } });
    await expect(storeGoogleCalendarVerified(test.connection, verified, now)).rejects.toThrow("cannot move backwards");
    expect(test.execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE"))).toBe(false);
  });
  it("rejects a mismatched configuration receipt instead of proving the requested configuration healthy", async () => {
    const test = database({ event_type: GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, schema_version: 1, status: "delivered",
      payload: { ...verified, configurationId: "c".repeat(64) } });
    await expect(readGoogleCalendarVerified(test.connection, configurationId)).rejects.toThrow("context is invalid");
  });
  it("accepts recovery state with the last incident retained, but rejects incomplete warning/clock shapes", () => {
    const incident = "10000000-0000-4000-8000-000000000001";
    expect(googleCalendarHealthStateSchema.safeParse({ ...state, incidentId: incident, openedAtUtc: state.lastTransitionAtUtc }).success).toBe(true);
    expect(googleCalendarHealthStateSchema.safeParse({ ...state, phase: "warning" }).success).toBe(false);
    expect(googleCalendarHealthStateSchema.safeParse({ ...state, incidentId: incident }).success).toBe(false);
    expect(googleCalendarHealthStateSchema.safeParse({ ...state, lastCheckedAtUtc: "2026-11-29T09:00:00.000Z" }).success).toBe(false);
  });
  it("uses only validated terminal context for malformed configuration fallback", async () => {
    const test = database({ event_type: GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, payload: JSON.stringify(state) });
    expect(await readLatestKnownCalendarConfiguration(test.connection)).toBe(configurationId);
    const malformed = database({ event_type: GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, payload: { ...state, unrelatedPrivateValue: "must-not-be-context" } });
    await expect(readLatestKnownCalendarConfiguration(malformed.connection)).rejects.toThrow();
  });
  it("fences an accepted-warning receipt to the original device/account/credential binding", async () => {
    const receipt = { configurationId, incidentId: "10000000-0000-4000-8000-000000000001",
      subscriptionId: "20000000-0000-4000-8000-000000000002", recipientAccountId: "30000000-0000-4000-8000-000000000003",
      credentialVersion: 3, acceptedAtUtc: now.toISOString() };
    const test = database({ event_type: "google_calendar.health.accepted.v1", schema_version: 1, status: "delivered", payload: receipt });
    await expect(storeCalendarHealthAccepted(test.connection, { ...receipt, credentialVersion: 4 }, now)).rejects.toThrow("acceptance context");
    expect(test.execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE"))).toBe(false);
  });
});
