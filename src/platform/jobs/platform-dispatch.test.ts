// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ reminders: vi.fn(), digest: vi.fn(), calendar: vi.fn(), health: vi.fn(), jobs: vi.fn(), outbox: vi.fn() }));
vi.mock("@/features/notifications/visit-reminders", () => ({ enqueueVisitRemindersIfDue: mocks.reminders }));
vi.mock("@/features/notifications/daily-digest", () => ({ enqueueDailyDigestEmailsIfDue: mocks.digest }));
vi.mock("@/platform/google-calendar/sync-service", () => ({ prepareGoogleCalendarSync: mocks.calendar }));
vi.mock("@/platform/google-calendar/health-monitor", () => ({ monitorGoogleCalendarHealth: mocks.health }));
vi.mock("./dispatcher", () => ({ dispatchJobBatch: mocks.jobs }));
vi.mock("@/platform/outbox", () => ({ dispatchOutboxBatch: mocks.outbox, productionOutboxAdaptersForPool: () => new Map() }));
import { dispatchPlatformWork } from "./platform-dispatch";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE } from "@/platform/google-calendar/sync-outbox";

const empty = { claimed: 0, deadLettered: 0, delivered: 0, retried: 0, stale: 0 };
beforeEach(() => {
  vi.clearAllMocks(); mocks.reminders.mockResolvedValue(0); mocks.digest.mockResolvedValue(undefined); mocks.calendar.mockResolvedValue(true);
  mocks.health.mockResolvedValue(undefined);
  mocks.jobs.mockResolvedValue({ ...empty, succeeded: 0 }); mocks.outbox.mockResolvedValue(empty);
});
describe("calendar synchronization after phone dispatch", () => {
  it("runs Google last and shares the existing abort signal and lease", async () => {
    const signal = new AbortController().signal;
    await dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal });
    expect(mocks.outbox).toHaveBeenCalledTimes(2);
    expect(mocks.outbox.mock.calls[0][1]).toMatchObject({ priorityEventType: "push.send.v1", signal, batchSize: 10 });
    expect(mocks.outbox.mock.calls[0][1]).not.toHaveProperty("priorityIdempotencyKeyPrefix");
    expect(mocks.outbox.mock.calls[1][1]).toMatchObject({ eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE], priorityIdempotencyKeyPrefix: "gcal-manual:", signal, batchSize: 1 });
    expect(mocks.outbox.mock.invocationCallOrder[0]).toBeLessThan(mocks.calendar.mock.invocationCallOrder[0]);
    expect(mocks.health.mock.invocationCallOrder[0]).toBeLessThan(mocks.reminders.mock.invocationCallOrder[0]);
  });
  it("does not query or synchronize calendars after push uses the request budget", async () => {
    const controller = new AbortController(); mocks.outbox.mockImplementationOnce(async () => { controller.abort(); return empty; });
    await dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal: controller.signal });
    expect(mocks.calendar).not.toHaveBeenCalled(); expect(mocks.outbox).toHaveBeenCalledOnce();
    expect(mocks.health).toHaveBeenCalledOnce();
  });
  it("drains queued phone alerts even if source preparation fails, then preserves the cron error", async () => {
    const failure = new Error("synthetic source failure"); mocks.reminders.mockRejectedValueOnce(failure);
    await expect(dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal: new AbortController().signal }))
      .rejects.toBe(failure);
    expect(mocks.health).toHaveBeenCalledOnce(); expect(mocks.outbox).toHaveBeenCalledOnce();
    expect(mocks.outbox.mock.calls[0][1]).toMatchObject({ priorityEventType: "push.send.v1" });
    expect(mocks.calendar).not.toHaveBeenCalled();
  });
  it("keeps timed phone dispatch available when the health observer itself fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      mocks.health.mockRejectedValueOnce(new Error("private provider details"));
      await dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal: new AbortController().signal });
      expect(mocks.reminders).toHaveBeenCalledOnce(); expect(mocks.outbox).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith("google_calendar_health_monitor_failed");
    } finally { warning.mockRestore(); }
  });
  it("does not prepare Google work in a tenant workspace or disabled configuration", async () => {
    await dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal: new AbortController().signal, workspaceCode: "another" });
    expect(mocks.calendar).not.toHaveBeenCalled(); expect(mocks.outbox).toHaveBeenCalledOnce();
    expect(mocks.health).not.toHaveBeenCalled();
    vi.clearAllMocks(); mocks.calendar.mockResolvedValue(false); mocks.outbox.mockResolvedValue(empty);
    await dispatchPlatformWork({} as Pool, { batchLimit: 10, correlationId: "fixture", signal: new AbortController().signal });
    expect(mocks.calendar).toHaveBeenCalledOnce(); expect(mocks.outbox).toHaveBeenCalledOnce();
  });
});
