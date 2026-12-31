// @vitest-environment node
import type { PoolConnection } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ enqueue: vi.fn() }));
vi.mock("@/platform/outbox/repository", () => ({ enqueueOutboxEvent: mocks.enqueue }));

import { enqueuePushDelivery, pushOutboxPayloadSchema, type PushOutboxPayload } from "./outbox-push";

const metadata = { configurationId: "a".repeat(64), incidentId: "30000000-0000-4000-8000-000000000003", phase: "warning" as const };
const normal: PushOutboxPayload = {
  subscriptionId: "10000000-0000-4000-8000-000000000001",
  recipientAccountId: "20000000-0000-4000-8000-000000000002", workspaceCode: "default", credentialVersion: 1,
  notification: { title: "Portal Pusula", body: "Takvim durumunu Ayarlar’da kontrol edin.",
    url: "/ayarlar", tag: "gcal-health", expiresAtUtc: "2026-11-29T12:15:00Z" },
};

beforeEach(() => { vi.resetAllMocks(); mocks.enqueue.mockResolvedValue({ id: metadata.incidentId, inserted: true }); });

describe("calendar health push payload contract", () => {
  it.each(["warning", "recovery"] as const)("persists strict %s metadata while preserving ordinary notification payloads", async (phase) => {
    expect(pushOutboxPayloadSchema.parse(normal)).toEqual(normal);
    const payload = { ...normal, calendarHealth: { ...metadata, phase } };
    const connection = {} as PoolConnection;
    await enqueuePushDelivery(connection, { availableAtUtc: "2026-11-29 12:00:00.000000", idempotencyKey: "health:test", payload });
    expect(mocks.enqueue).toHaveBeenCalledWith(connection, expect.objectContaining({
      eventType: "push.send.v1", schemaVersion: 1, payload,
    }));
  });

  it.each([
    { ...metadata, configurationId: "A".repeat(64) }, { ...metadata, configurationId: "a".repeat(63) },
    { ...metadata, incidentId: "invalid" }, { ...metadata, phase: "healthy" },
    { ...metadata, privateKey: "must-not-be-accepted" }, null,
  ])("rejects malformed or additional calendar health fields before enqueue", async (calendarHealth) => {
    const payload = { ...normal, calendarHealth } as unknown as PushOutboxPayload;
    await expect(enqueuePushDelivery({} as PoolConnection, { availableAtUtc: "2026-11-29T12:00:00Z",
      idempotencyKey: "health:test", payload })).rejects.toThrow();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("rejects mixing a visit reminder with a calendar health notification", () => {
    expect(pushOutboxPayloadSchema.safeParse({ ...normal, calendarHealth: metadata,
      visit: { id: metadata.incidentId, startsAtUtc: "2026-11-29T12:15:00Z", leadMinutes: 15 } }).success).toBe(false);
  });
});
