// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ claim: vi.fn() }));
vi.mock("./repository", () => ({ claimOutboxEvents: mocks.claim, completeOutboxDelivery: vi.fn(), recordOutboxFailure: vi.fn() }));
import { dispatchOutboxBatch } from "./dispatcher";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE } from "@/platform/google-calendar/sync-outbox";
const base = { adapters: new Map(), backoffPolicy: { baseDelayMs: 1000, maximumDelayMs: 60000 }, batchSize: 2,
  clock: { now: () => new Date("2026-11-14T12:00:00Z") }, leaseDurationMs: 30_000, leaseOwner: "dispatcher-fixture" };
beforeEach(() => { vi.clearAllMocks(); mocks.claim.mockResolvedValue([]); });
describe("outbox calendar phase isolation", () => {
  it("excludes Google work from generic and immediate phone dispatches", async () => {
    await dispatchOutboxBatch({} as Pool, { ...base, priorityEventType: "push.send.v1" });
    expect(mocks.claim).toHaveBeenCalledWith({}, expect.objectContaining({ excludedEventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE], priorityEventType: "push.send.v1" }));
    expect(mocks.claim.mock.calls[0][1]).not.toHaveProperty("priorityIdempotencyKeyPrefix");
  });
  it("allows only explicitly selected Google work in the calendar phase", async () => {
    await dispatchOutboxBatch({} as Pool, { ...base, eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE], priorityIdempotencyKeyPrefix: "gcal-manual:" });
    expect(mocks.claim).toHaveBeenCalledWith({}, expect.objectContaining({ eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE], priorityIdempotencyKeyPrefix: "gcal-manual:" }));
    expect(mocks.claim.mock.calls[0][1]).not.toHaveProperty("excludedEventTypes");
  });
});
