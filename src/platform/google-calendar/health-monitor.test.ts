// @vitest-environment node
import type { Pool, PoolConnection } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({
  environment: { enabled: true, configurationId: "a".repeat(64) } as { enabled: boolean; configurationId: string },
  configurationError: false, primary: true, state: null as unknown, verified: null as unknown, job: null as unknown,
  sourceHash: "b".repeat(64), sourceError: false, devices: [] as unknown[], accepted: new Set<string>(),
  knownConfiguration: null as string | null, enqueued: new Set<string>(), queued: [] as unknown[],
}));
const connection = { execute: vi.fn(async () => [[{ id: "10000000-0000-4000-8000-000000000001", credential_version: 3 }]]) };
vi.mock("@/platform/jobs/mysql-transaction", () => ({
  withUtcTransaction: vi.fn(async (_pool, callback) => callback(connection)),
  withUtcConsistentRead: vi.fn(async (_pool, callback) => callback(connection)),
}));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: () => {
  if (fixture.configurationError) throw new Error("Synthetic private configuration detail");
  return fixture.environment;
} }));
vi.mock("./sync-service", () => ({ isGoogleCalendarPrimaryPool: () => fixture.primary }));
vi.mock("./sync-repository", () => ({ readCalendarSourceSnapshot: async () => {
  if (fixture.sourceError) throw new Error("Synthetic private source detail");
  return { sourceHash: fixture.sourceHash };
} }));
vi.mock("@/platform/push/subscription-service", () => ({ listActivePushSubscriptionsForWorkspace: async () => fixture.devices }));
vi.mock("@/platform/push/outbox-push", () => ({ enqueuePushDelivery: async (_connection: unknown, input: { idempotencyKey: string }) => {
  const inserted = !fixture.enqueued.has(input.idempotencyKey);
  fixture.enqueued.add(input.idempotencyKey); if (inserted) fixture.queued.push(input);
  return { inserted };
} }));
vi.mock("./health-repository", () => ({
  readGoogleCalendarVerified: async () => fixture.verified,
  readCurrentCalendarHealthJob: async () => fixture.job,
  readLatestKnownCalendarConfiguration: async () => fixture.knownConfiguration,
  readGoogleCalendarHealthState: async () => fixture.state,
  lockGoogleCalendarHealthState: async (_connection: unknown, configurationId: string, now: Date) => {
    fixture.state ??= { configurationId, phase: "healthy", incidentId: null, openedAtUtc: null,
      firstSeenAtUtc: now.toISOString(), lastTransitionAtUtc: now.toISOString(), lastCheckedAtUtc: now.toISOString(), activeDevices: 0 };
    return fixture.state;
  },
  storeGoogleCalendarHealthState: async (_connection: unknown, state: unknown) => { fixture.state = state; },
  storeGoogleCalendarVerified: vi.fn(async (_connection: unknown, receipt: unknown) => { fixture.verified = receipt; }),
  storeCalendarHealthAccepted: vi.fn(async (_connection: unknown, receipt: { subscriptionId: string; recipientAccountId: string; credentialVersion: number }) => {
    fixture.accepted.add(`${receipt.subscriptionId}:${receipt.recipientAccountId}:${receipt.credentialVersion}`);
  }),
  readCalendarHealthAcceptedRecipients: async () => fixture.accepted,
  readCalendarHealthDeliveryCounts: async () => ({ warningQueued: 0, recoveryQueued: 0 }),
}));
import { calendarHealthPushIsCurrent, evaluateCalendarHealth, getCalendarHealthMonitorStatus,
  monitorGoogleCalendarHealth, recordCalendarHealthPushAccepted, recordGoogleCalendarVerified } from "./health-monitor";
import { storeCalendarHealthAccepted, storeGoogleCalendarVerified,
  type CalendarHealthJob, type GoogleCalendarHealthState, type GoogleCalendarVerified } from "./health-repository";

const pool = {} as Pool;
const now = new Date("2026-11-29T12:00:00.000Z");
const configurationId = "a".repeat(64);
const sourceHash = "b".repeat(64);
const ownerId = "10000000-0000-4000-8000-000000000001";
const deviceId = "20000000-0000-4000-8000-000000000002";
const incidentId = "30000000-0000-4000-8000-000000000003";
const device = { id: deviceId, workspaceCode: "default", userAccountId: ownerId, credentialVersion: 3 };
function state(change: Partial<GoogleCalendarHealthState> = {}): GoogleCalendarHealthState {
  return { configurationId, phase: "healthy", incidentId: null, openedAtUtc: null, firstSeenAtUtc: now.toISOString(),
    lastTransitionAtUtc: now.toISOString(), lastCheckedAtUtc: now.toISOString(), activeDevices: 0, ...change };
}
function job(status: CalendarHealthJob["status"], ageMinutes: number): CalendarHealthJob {
  const at = new Date(now.getTime() - ageMinutes * 60_000).toISOString();
  return { status, createdAtUtc: at, updatedAtUtc: at };
}
function verified(change: Partial<GoogleCalendarVerified> = {}): GoogleCalendarVerified {
  return { configurationId, sourceHash, verifiedAtUtc: now.toISOString(), ...change };
}
function evaluate(change: Partial<Parameters<typeof evaluateCalendarHealth>[0]> = {}) {
  return evaluateCalendarHealth({ state: state(), verified: null, sourceHash, sourceFailed: false, job: null, now, ...change });
}

beforeEach(() => {
  fixture.environment = { enabled: true, configurationId }; fixture.configurationError = false; fixture.primary = true;
  fixture.state = null; fixture.verified = null; fixture.job = null; fixture.sourceHash = sourceHash; fixture.sourceError = false;
  fixture.devices = []; fixture.accepted = new Set(); fixture.knownConfiguration = null;
  fixture.enqueued = new Set(); fixture.queued = []; vi.clearAllMocks();
});

describe("Calendar health thresholds and explicit verification", () => {
  it("uses the persisted two-hour bootstrap grace instead of historical sync job acknowledgements", () => {
    expect(evaluate({ job: job("delivered", 500) })).toEqual({ failing: false, recovered: false });
    expect(evaluate({ state: state({ firstSeenAtUtc: "2026-11-29T10:00:00.001Z" }) }).failing).toBe(false);
    expect(evaluate({ state: state({ firstSeenAtUtc: "2026-11-29T10:00:00.000Z" }) }).failing).toBe(true);
  });
  it.each(["pending", "retry", "leased"] as const)("warns after ten minutes of a current %s generation", status => {
    expect(evaluate({ job: job(status, 9.99) }).failing).toBe(false);
    expect(evaluate({ job: job(status, 10) }).failing).toBe(true);
  });
  it("opens for source failure/dead-letter, while a later explicit current verification supersedes old failures", () => {
    expect(evaluate({ sourceFailed: true }).failing).toBe(true);
    expect(evaluate({ job: job("dead_letter", 0) }).failing).toBe(true);
    expect(evaluate({ verified: verified(), job: job("dead_letter", 1) })).toEqual({ failing: false, recovered: true });
    expect(evaluate({ verified: verified({ sourceHash: "c".repeat(64) }), job: job("dead_letter", 1) }).failing).toBe(true);
  });
  it("requires fresh current-source verification after the incident opened before declaring recovery", () => {
    const warning = state({ phase: "warning", incidentId, openedAtUtc: "2026-11-29T11:30:00.000Z" });
    expect(evaluate({ state: warning, verified: verified({ verifiedAtUtc: "2026-11-29T11:00:00.000Z" }) }).recovered).toBe(false);
    expect(evaluate({ state: warning, verified: verified({ sourceHash: "c".repeat(64) }) }).recovered).toBe(false);
    expect(evaluate({ state: warning, verified: verified() }).recovered).toBe(true);
    expect(evaluate({ verified: verified({ verifiedAtUtc: "2026-11-29T10:00:00.000Z" }) }).failing).toBe(true);
  });
});

describe("Calendar health durable transitions", () => {
  it("persists bootstrap with no enrolled devices, and never creates a fake successful verification", async () => {
    await monitorGoogleCalendarHealth(pool, now);
    expect(fixture.state).toMatchObject({ firstSeenAtUtc: now.toISOString(), phase: "healthy", activeDevices: 0 });
    expect(storeGoogleCalendarVerified).not.toHaveBeenCalled();
    await monitorGoogleCalendarHealth(pool, new Date(now.getTime() + 2 * 60 * 60_000));
    expect(fixture.state).toMatchObject({ phase: "warning", firstSeenAtUtc: now.toISOString() });
    expect(fixture.queued).toEqual([]);
  });
  it("deduplicates one incident across scans and source edits, while admitting a newly enrolled owner device once", async () => {
    fixture.sourceError = true;
    fixture.devices = [device, { ...device, id: "40000000-0000-4000-8000-000000000004", credentialVersion: 2 },
      { ...device, id: "50000000-0000-4000-8000-000000000005", workspaceCode: "another" }];
    expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 1, recoveryQueued: 0 });
    const opened = (fixture.state as GoogleCalendarHealthState).incidentId;
    fixture.sourceHash = "c".repeat(64);
    expect(await monitorGoogleCalendarHealth(pool, new Date(now.getTime() + 60_000))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    fixture.devices.push({ ...device, id: "60000000-0000-4000-8000-000000000006" });
    expect((await monitorGoogleCalendarHealth(pool, new Date(now.getTime() + 120_000))).warningQueued).toBe(1);
    expect((fixture.state as GoogleCalendarHealthState).incidentId).toBe(opened);
    expect(fixture.queued).toHaveLength(2);
  });
  it("queues recovery only for an explicitly accepted warning and closes the incident without claiming seen delivery", async () => {
    fixture.devices = [device]; fixture.sourceError = true;
    await monitorGoogleCalendarHealth(pool, now);
    const opened = (fixture.state as GoogleCalendarHealthState).incidentId!;
    fixture.sourceError = false; fixture.verified = verified();
    expect((await monitorGoogleCalendarHealth(pool, now)).recoveryQueued).toBe(0);
    await recordCalendarHealthPushAccepted(pool, { configurationId, incidentId: opened, phase: "warning" },
      { subscriptionId: deviceId, recipientAccountId: ownerId, credentialVersion: 3 }, now);
    expect((await monitorGoogleCalendarHealth(pool, now)).recoveryQueued).toBe(1);
    expect((await monitorGoogleCalendarHealth(pool, now)).recoveryQueued).toBe(0);
    expect(fixture.state).toMatchObject({ phase: "healthy", incidentId: opened });
  });
  it("uses a prior known context for malformed config, but suppresses intentional disable and unknown bootstrap context", async () => {
    fixture.devices = [device]; fixture.configurationError = true;
    expect((await monitorGoogleCalendarHealth(pool, now)).warningQueued).toBe(0);
    fixture.knownConfiguration = configurationId;
    expect((await monitorGoogleCalendarHealth(pool, now)).warningQueued).toBe(1);
    fixture.configurationError = false; fixture.environment.enabled = false;
    expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 0, recoveryQueued: 0 });
  });
  it("records explicit verification only through its dedicated primary-pool entry point", async () => {
    await recordGoogleCalendarVerified(pool, { configurationId, sourceHash }, now);
    expect(storeGoogleCalendarVerified).toHaveBeenCalledWith(connection as unknown as PoolConnection, verified(), now);
    fixture.primary = false;
    await expect(recordGoogleCalendarVerified(pool, { configurationId, sourceHash }, now)).rejects.toThrow("context");
  });
});

describe("Calendar health delivery fences and owner metadata", () => {
  it("drops queued stale warnings after verification, and drops recovery after another failure or incident", async () => {
    fixture.state = state({ phase: "warning", incidentId, openedAtUtc: now.toISOString() });
    fixture.sourceError = true;
    expect(await calendarHealthPushIsCurrent(pool, { configurationId, incidentId, phase: "warning" }, now)).toBe(true);
    fixture.sourceError = false; fixture.verified = verified();
    expect(await calendarHealthPushIsCurrent(pool, { configurationId, incidentId, phase: "warning" }, now)).toBe(false);
    fixture.state = { ...(fixture.state as GoogleCalendarHealthState), phase: "healthy" };
    expect(await calendarHealthPushIsCurrent(pool, { configurationId, incidentId, phase: "recovery" }, now)).toBe(true);
    fixture.sourceError = true;
    expect(await calendarHealthPushIsCurrent(pool, { configurationId, incidentId, phase: "recovery" }, now)).toBe(false);
    expect(await calendarHealthPushIsCurrent(pool, { configurationId, incidentId: deviceId, phase: "warning" }, now)).toBe(false);
  });
  it("reports only current-owner eligible device counts and safe status fields", async () => {
    fixture.devices = [device, { ...device, id: incidentId, credentialVersion: 2 }, { ...device, id: ownerId, userAccountId: deviceId }];
    const result = await getCalendarHealthMonitorStatus(pool, configurationId, { userAccountId: ownerId, credentialVersion: 3 });
    expect(result).toEqual({ state: "starting", lastCheckedAtUtc: null, lastVerifiedAtUtc: null,
      eligibleDeviceCount: 1, warningQueued: 0, recoveryQueued: 0 });
    expect(JSON.stringify(result)).not.toContain(ownerId);
    await recordCalendarHealthPushAccepted(pool, { configurationId, incidentId, phase: "recovery" },
      { subscriptionId: deviceId, recipientAccountId: ownerId, credentialVersion: 3 }, now);
    expect(storeCalendarHealthAccepted).not.toHaveBeenCalled();
  });
});
