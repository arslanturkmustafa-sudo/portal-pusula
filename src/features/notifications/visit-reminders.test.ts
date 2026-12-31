import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ enabled: vi.fn(), devices: vi.fn(), execute: vi.fn(), enqueue: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/platform/config/push-env", () => ({ pushNotificationsEnabled: mocks.enabled }));
vi.mock("@/platform/push/subscription-service", () => ({ listActivePushSubscriptionsForWorkspace: mocks.devices }));
vi.mock("@/platform/push/outbox-push", () => ({ enqueuePushDelivery: mocks.enqueue }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcTransaction: (_pool: unknown, run: (c: unknown) => unknown) => run({ execute: mocks.execute }) }));

import { dueVisitReminder, enqueueVisitRemindersIfDue, utcInstant } from "./visit-reminders";

const visit = { id: "10000000-0000-4000-8000-000000000001", startsAtUtc: "2026-11-14 07:30:00.000000" };
const device = { id: "20000000-0000-4000-8000-000000000001", userAccountId: "30000000-0000-4000-8000-000000000001", credentialVersion: 2, createdAtUtc: "2026-11-14 06:00:00.000000" };

describe("timed visit phone reminders", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.enabled.mockReturnValue(true);
    mocks.devices.mockResolvedValue([device]);
    mocks.execute.mockResolvedValueOnce([[{ id: device.userAccountId, credential_version: 2 }]]).mockResolvedValue([[{ id: visit.id, starts_at_utc: visit.startsAtUtc }]]);
  });

  it("targets 09:30 and 10:15 Istanbul for a 10:30 visit and expires each previous stage", () => {
    expect(dueVisitReminder(visit, new Date("2026-11-14T06:29:59Z"))).toBeNull();
    expect(dueVisitReminder(visit, new Date("2026-11-14T06:30:00Z"))).toEqual({ leadMinutes: 60, dueAt: new Date("2026-11-14T06:30:00Z"), expiresAt: new Date("2026-11-14T07:15:00Z") });
    expect(dueVisitReminder(visit, new Date("2026-11-14T07:15:00Z"))).toEqual({ leadMinutes: 15, dueAt: new Date("2026-11-14T07:15:00Z"), expiresAt: new Date("2026-11-14T07:30:00Z") });
    expect(dueVisitReminder(visit, new Date("2026-11-14T07:30:00Z"))).toBeNull();
    expect(utcInstant(visit.startsAtUtc)).toEqual(new Date("2026-11-14T07:30:00Z"));
  });

  it("queues per-device reminders with stable schedule identity and generic lockscreen text", async () => {
    expect(await enqueueVisitRemindersIfDue({} as Pool, new Date("2026-11-14T06:30:00Z"), "default")).toBe(1);
    expect(mocks.devices).toHaveBeenCalledWith("default");
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      idempotencyKey: expect.stringMatching(/^visit-push:.*:60:/u),
      payload: expect.objectContaining({
        subscriptionId: device.id, recipientAccountId: device.userAccountId, workspaceCode: "default", credentialVersion: 2,
        notification: expect.objectContaining({ title: "Program hatırlatması", expiresAtUtc: "2026-11-14 07:15:00.000000", url: "/gunluk-plan?date=2026-11-14&view=day" }),
        visit: { id: visit.id, startsAtUtc: visit.startsAtUtc, leadMinutes: 60 },
      }),
    }));
  });

  it("does not access tables while disabled or replay reminders from before enrollment", async () => {
    mocks.enabled.mockReturnValue(false);
    expect(await enqueueVisitRemindersIfDue({} as Pool, new Date("2026-11-14T06:30:00Z"), "default")).toBe(0);
    expect(mocks.devices).not.toHaveBeenCalled();
    mocks.enabled.mockReturnValue(true);
    mocks.devices.mockResolvedValue([{ ...device, createdAtUtc: "2026-11-14 06:31:00.000000" }]);
    expect(await enqueueVisitRemindersIfDue({} as Pool, new Date("2026-11-14T06:32:00Z"), "default")).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("does not queue for a revoked credential version", async () => {
    mocks.devices.mockResolvedValue([{ ...device, credentialVersion: 1 }]);
    expect(await enqueueVisitRemindersIfDue({} as Pool, new Date("2026-11-14T06:30:00Z"), "other")).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
