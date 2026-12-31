// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn() }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcTransaction: async (_pool: unknown, operation: (connection: unknown) => Promise<unknown>) => operation(mocks) }));
import { claimOutboxEvents } from "./repository";
const now = new Date("2026-11-14T12:00:00Z");
const base = { batchSize: 1, clock: { now: () => now }, leaseDurationMs: 30_000, leaseOwner: "selection-fixture" };
beforeEach(() => { vi.clearAllMocks(); mocks.execute.mockResolvedValue([[]]); mocks.query.mockResolvedValue([{ affectedRows: 0 }]); });

describe("outbox event selection", () => {
  it("keeps event filters parameterized and retains push priority parameter ordering", async () => {
    await claimOutboxEvents({} as Pool, { ...base, eventTypes: ["push.send.v1"], excludedEventTypes: ["google_calendar.sync"], priorityEventType: "push.send.v1" });
    const [sql, parameters] = mocks.execute.mock.calls[0];
    expect(sql).toContain("event_type IN (?)"); expect(sql).toContain("event_type NOT IN (?)");
    expect(sql).not.toContain("google_calendar.sync");
    expect(parameters).toEqual(["2026-11-14 12:00:00.000000", "2026-11-14 12:00:00.000000", "push.send.v1", "google_calendar.sync", "push.send.v1"]);
    expect(sql).not.toContain("LEFT(idempotency_key");
    expect(mocks.query.mock.calls[0][1]).toEqual(["2026-11-14 12:00:00.000000", "2026-11-14 12:00:00.000000", "push.send.v1", "google_calendar.sync"]);
  });
  it("prioritizes the newest literal-prefix manual work after event priority without reordering other queue age", async () => {
    const prefix = "gcal-manual:%_";
    await claimOutboxEvents({} as Pool, { ...base, eventTypes: ["google_calendar.sync"],
      priorityEventType: "push.send.v1", priorityIdempotencyKeyPrefix: prefix });
    const [sql, parameters] = mocks.execute.mock.calls[0];
    const eventOrder = sql.indexOf("CASE WHEN event_type = ?");
    const prefixOrder = sql.indexOf("CASE WHEN LEFT(idempotency_key, CHAR_LENGTH(?)) = ?");
    const newestManualOrder = sql.indexOf("CASE WHEN LEFT(idempotency_key, CHAR_LENGTH(?)) = ? THEN created_at_utc ELSE NULL END DESC");
    const ageOrder = sql.indexOf("CASE WHEN status = 'leased'");
    expect(eventOrder).toBeGreaterThan(-1); expect(prefixOrder).toBeGreaterThan(eventOrder);
    expect(newestManualOrder).toBeGreaterThan(prefixOrder); expect(ageOrder).toBeGreaterThan(newestManualOrder);
    expect(sql).not.toContain("LIKE"); expect(sql).not.toContain(prefix);
    expect(parameters).toEqual(["2026-11-14 12:00:00.000000", "2026-11-14 12:00:00.000000",
      "google_calendar.sync", "push.send.v1", prefix, prefix, prefix, prefix]);
    expect(mocks.query.mock.calls[0][1]).toEqual(["2026-11-14 12:00:00.000000", "2026-11-14 12:00:00.000000", "google_calendar.sync"]);
  });
  it.each([":", "x".repeat(64)])("accepts canonical prefix length boundaries", async (prefix) => {
    await claimOutboxEvents({} as Pool, { ...base, priorityIdempotencyKeyPrefix: prefix });
    expect(mocks.execute.mock.calls[0][1]).toEqual(["2026-11-14 12:00:00.000000", "2026-11-14 12:00:00.000000", prefix, prefix, prefix, prefix]);
  });
  it.each(["", "x".repeat(65), "gcal manual:", "gcal\nmanual:", "takvim:ş", "\u007f"])("rejects noncanonical prefix %j before touching the database", async (prefix) => {
    await expect(claimOutboxEvents({} as Pool, { ...base, priorityIdempotencyKeyPrefix: prefix })).rejects.toThrow();
    expect(mocks.execute).not.toHaveBeenCalled(); expect(mocks.query).not.toHaveBeenCalled();
  });
  it.each([{ eventTypes: [] }, { eventTypes: ["x", "x"] }, { excludedEventTypes: ["bad\nvalue"] }])("rejects invalid selection before touching the database", async (selection) => {
    await expect(claimOutboxEvents({} as Pool, { ...base, ...selection })).rejects.toThrow(); expect(mocks.execute).not.toHaveBeenCalled();
  });
});
