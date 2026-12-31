import "server-only";

import { randomUUID } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { enqueueOutboxEvent } from "@/platform/outbox/repository";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE, GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION, googleCalendarSyncPayloadSchema } from "./sync-outbox";
import { readCalendarSourceSnapshot } from "./sync-repository";
import { isGoogleCalendarPrimaryPool } from "./sync-service";

export const GOOGLE_CALENDAR_MANUAL_EVENT_TYPE = "google_calendar.manual.v1";
export const GOOGLE_CALENDAR_MANUAL_COOLDOWN_MS = 60_000;
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const requestReceiptSchema = z.object({
  configurationId: digest,
  lastRequestedAtUtc: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
    .refine(value => Number.isFinite(Date.parse(value))).nullable(),
}).strict();

export class ManualCalendarSyncError extends Error {
  constructor(readonly code: "disabled" | "unavailable") {
    super("Manual calendar synchronization could not be requested."); this.name = "ManualCalendarSyncError";
  }
}

export type ManualCalendarSyncResult = Readonly<{ status: "queued" | "cooldown"; retryAfterSeconds: number }>;

export async function requestManualGoogleCalendarSync(pool: Pool, now: Date): Promise<ManualCalendarSyncResult> {
  try {
    if (!isGoogleCalendarPrimaryPool(pool) || !Number.isFinite(now.getTime()) || now.getTime() < 0) throw new ManualCalendarSyncError("unavailable");
    const environment = getGoogleCalendarEnvironment();
    if (!environment.enabled) throw new ManualCalendarSyncError("disabled");
    const configurationId = digest.parse(environment.configurationId);
    return await withUtcTransaction(pool, async connection => {
      const utc = toUtcDateTime6(now);
      const receiptKey = `gcal-manual-state:${configurationId}`;
      // A single unique terminal receipt serializes concurrent HTTP requests.
      // The timestamp enforces sixty seconds even across a minute boundary.
      await connection.execute(`INSERT INTO outbox_event
        (id, event_type, schema_version, payload, idempotency_key, available_at_utc,
         status, attempt_count, max_attempts, delivered_at_utc, created_at_utc, updated_at_utc)
        VALUES (?, ?, 1, ?, ?, ?, 'delivered', 0, 1, ?, ?, ?)
        ON DUPLICATE KEY UPDATE id = id`, [randomUUID(), GOOGLE_CALENDAR_MANUAL_EVENT_TYPE,
      JSON.stringify({ configurationId, lastRequestedAtUtc: null }), receiptKey, utc, utc, utc, utc]);
      const [rows] = await connection.execute<RowDataPacket[]>(`SELECT event_type, schema_version, status, payload
        FROM outbox_event WHERE idempotency_key = ? LIMIT 1 FOR UPDATE`, [receiptKey]);
      if (rows.length !== 1 || rows[0].event_type !== GOOGLE_CALENDAR_MANUAL_EVENT_TYPE
        || Number(rows[0].schema_version) !== 1 || rows[0].status !== "delivered") throw new ManualCalendarSyncError("unavailable");
      const receipt = requestReceiptSchema.parse(typeof rows[0].payload === "string" ? JSON.parse(rows[0].payload) : rows[0].payload);
      if (receipt.configurationId !== configurationId) throw new ManualCalendarSyncError("unavailable");
      if (receipt.lastRequestedAtUtc !== null) {
        // Concurrent handlers can acquire the row lock in a different order
        // from their captured timestamps. An older request stays throttled.
        const elapsed = Math.max(0, now.getTime() - Date.parse(receipt.lastRequestedAtUtc));
        if (elapsed < GOOGLE_CALENDAR_MANUAL_COOLDOWN_MS) return { status: "cooldown",
          retryAfterSeconds: Math.ceil((GOOGLE_CALENDAR_MANUAL_COOLDOWN_MS - elapsed) / 1000) };
      }
      const snapshot = await readCalendarSourceSnapshot(connection);
      const payload = googleCalendarSyncPayloadSchema.parse({ workspaceCode: PRIMARY_WORKSPACE_CODE, configurationId,
        sourceHash: snapshot.sourceHash, sourceCount: snapshot.visits.length, hourBucket: Math.floor(now.getTime() / 3_600_000) });
      await enqueueOutboxEvent(connection, { eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE, schemaVersion: GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION,
        idempotencyKey: `gcal-manual:${configurationId}:${Math.floor(now.getTime() / 60_000)}`,
        availableAtUtc: utc, maxAttempts: 5, payload });
      const [updated] = await connection.execute<ResultSetHeader>(`UPDATE outbox_event SET payload = ?, updated_at_utc = ?, delivered_at_utc = ?
        WHERE idempotency_key = ? AND event_type = ? AND schema_version = 1 AND BINARY status = 'delivered'`,
      [JSON.stringify({ configurationId, lastRequestedAtUtc: now.toISOString() }), utc, utc, receiptKey, GOOGLE_CALENDAR_MANUAL_EVENT_TYPE]);
      if (updated.affectedRows !== 1) throw new ManualCalendarSyncError("unavailable");
      return { status: "queued", retryAfterSeconds: 60 };
    });
  } catch (error) {
    if (error instanceof ManualCalendarSyncError) throw error;
    throw new ManualCalendarSyncError("unavailable");
  }
}
