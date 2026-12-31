// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ primary: true, enabled: true, environmentError: false,
  receipt: null as null | { event_type: string; schema_version: number; status: string; payload: unknown },
  sourceHash: "b".repeat(64), sourceError: false, tail: Promise.resolve() }));
const execute = vi.fn(async (sql: string, parameters: unknown[]) => {
  if (sql.startsWith("INSERT")) fixture.receipt ??= { event_type: String(parameters[1]), schema_version: 1, status: "delivered", payload: String(parameters[2]) };
  if (sql.startsWith("SELECT")) return [fixture.receipt ? [fixture.receipt] : []];
  if (sql.startsWith("UPDATE")) fixture.receipt!.payload = String(parameters[0]);
  return [{ affectedRows: 1 }];
});
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcTransaction: async (_pool: unknown, callback: (connection: unknown) => Promise<unknown>) => {
  const previous = fixture.tail;
  let unlock!: () => void;
  fixture.tail = new Promise<void>(resolve => { unlock = resolve; });
  await previous;
  try { return await callback({ execute }); } finally { unlock(); }
} }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: () => {
  if (fixture.environmentError) throw new Error("Synthetic private configuration details");
  return { enabled: fixture.enabled, configurationId: "a".repeat(64) };
} }));
vi.mock("./sync-service", () => ({ isGoogleCalendarPrimaryPool: () => fixture.primary }));
vi.mock("./sync-repository", () => ({ readCalendarSourceSnapshot: vi.fn(async () => {
  if (fixture.sourceError) throw new Error("Synthetic private source details");
  return { sourceHash: fixture.sourceHash, visits: [{ synthetic: true }] };
}) }));
vi.mock("@/platform/outbox/repository", () => ({ enqueueOutboxEvent: vi.fn(async () => ({ inserted: true })) }));
import { requestManualGoogleCalendarSync, ManualCalendarSyncError } from "./manual-sync";
import { enqueueOutboxEvent } from "@/platform/outbox/repository";
import { readCalendarSourceSnapshot } from "./sync-repository";

const pool = {} as Pool;
const configurationId = "a".repeat(64);
const now = new Date("2026-11-29T12:00:59.900Z");
beforeEach(() => {
  fixture.primary = true; fixture.enabled = true; fixture.environmentError = false;
  fixture.receipt = null; fixture.sourceHash = "b".repeat(64); fixture.sourceError = false; fixture.tail = Promise.resolve();
  vi.clearAllMocks();
});

describe("Manual Google Calendar synchronization requests", () => {
  it("queues a fresh current snapshot without changing the adapter payload or any existing job", async () => {
    expect(await requestManualGoogleCalendarSync(pool, now)).toEqual({ status: "queued", retryAfterSeconds: 60 });
    expect(enqueueOutboxEvent).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      eventType: "google_calendar.sync", schemaVersion: 1, maxAttempts: 5,
      idempotencyKey: `gcal-manual:${configurationId}:${Math.floor(now.getTime() / 60_000)}`,
      availableAtUtc: "2026-11-29 12:00:59.900000", payload: { workspaceCode: "default", configurationId,
        sourceHash: "b".repeat(64), sourceCount: 1, hourBucket: Math.floor(now.getTime() / 3_600_000) },
    });
    expect(execute.mock.calls.filter(([sql]) => sql.startsWith("UPDATE"))).toHaveLength(1);
    expect(execute.mock.calls.find(([sql]) => sql.startsWith("UPDATE"))?.[1].at(-1)).toBe("google_calendar.manual.v1");
  });
  it("coalesces rapid concurrent clicks into one queued request", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => requestManualGoogleCalendarSync(pool, now)));
    expect(results.filter(result => result.status === "queued")).toHaveLength(1);
    expect(results.filter(result => result.status === "cooldown")).toHaveLength(4);
    expect(enqueueOutboxEvent).toHaveBeenCalledOnce();
    expect(readCalendarSourceSnapshot).toHaveBeenCalledOnce();
  });
  it("enforces sixty elapsed seconds across a minute boundary and accepts a current source at the boundary", async () => {
    await requestManualGoogleCalendarSync(pool, now);
    fixture.sourceHash = "c".repeat(64);
    expect(await requestManualGoogleCalendarSync(pool, new Date("2026-11-29T12:01:00.100Z")))
      .toEqual({ status: "cooldown", retryAfterSeconds: 60 });
    expect(readCalendarSourceSnapshot).toHaveBeenCalledOnce();
    expect(await requestManualGoogleCalendarSync(pool, new Date(now.getTime() + 60_000)))
      .toEqual({ status: "queued", retryAfterSeconds: 60 });
    expect(vi.mocked(enqueueOutboxEvent).mock.calls[1][1].payload).toMatchObject({ sourceHash: "c".repeat(64) });
    expect(vi.mocked(enqueueOutboxEvent).mock.calls[0][1].idempotencyKey).not.toBe(vi.mocked(enqueueOutboxEvent).mock.calls[1][1].idempotencyKey);
  });
  it("rejects disabled/malformed/tenant requests and conservatively throttles an older concurrent timestamp", async () => {
    fixture.enabled = false;
    await expect(requestManualGoogleCalendarSync(pool, now)).rejects.toMatchObject({ code: "disabled" });
    fixture.enabled = true; fixture.environmentError = true;
    await expect(requestManualGoogleCalendarSync(pool, now)).rejects.toMatchObject({ code: "unavailable" });
    fixture.environmentError = false; fixture.primary = false;
    await expect(requestManualGoogleCalendarSync(pool, now)).rejects.toMatchObject({ code: "unavailable" });
    expect(execute).not.toHaveBeenCalled();
    fixture.primary = true; await requestManualGoogleCalendarSync(pool, now);
    expect(await requestManualGoogleCalendarSync(pool, new Date(now.getTime() - 1))).toEqual({ status: "cooldown", retryAfterSeconds: 60 });
    expect(enqueueOutboxEvent).toHaveBeenCalledOnce();
  });
  it("returns only a safe error on source failure and never consumes cooldown before enqueueing", async () => {
    fixture.sourceError = true;
    await expect(requestManualGoogleCalendarSync(pool, now)).rejects.toBeInstanceOf(ManualCalendarSyncError);
    expect(enqueueOutboxEvent).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE"))).toBe(false);
  });
});
