import "server-only";

import type { Pool, RowDataPacket } from "mysql2/promise";
import { z } from "zod";

import { withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE } from "./sync-outbox";
import { calendarIsoInstant } from "./sync-repository";

const errorCodes = ["delivery_failed", "lease_expired", "unexpected_error"] as const;
const isoTimestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine((value) => Number.isFinite(Date.parse(value)));
const latestSchema = z.object({
  status: z.enum(["pending", "retry", "leased", "delivered", "dead_letter"]),
  attemptCount: z.number().int().min(0).max(65_535),
  maxAttempts: z.number().int().min(1).max(65_535),
  createdAtUtc: isoTimestamp,
  updatedAtUtc: isoTimestamp,
  deliveredAtUtc: isoTimestamp.nullable(),
  lastErrorCode: z.enum(errorCodes).nullable(),
  matchesCurrentSource: z.boolean(),
}).refine((value) => value.attemptCount <= value.maxAttempts);

// Parse again at the HTTP boundary so only these fields can reach the owner.
export const calendarDiagnosticsHistorySchema = z.object({
  latest: latestSchema.nullable(),
  lastSuccessfulAtUtc: isoTimestamp.nullable(),
});
export type CalendarDiagnosticsHistory = z.infer<typeof calendarDiagnosticsHistorySchema>;

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" && !(value instanceof Date)) throw new Error("Calendar history timestamp is invalid.");
  return calendarIsoInstant(value);
}

export async function getGoogleCalendarDiagnosticsHistory(
  pool: Pool,
  configurationId: string,
  sourceHash: string,
): Promise<CalendarDiagnosticsHistory> {
  if (!/^[0-9a-f]{64}$/u.test(configurationId) || !/^[0-9a-f]{64}$/u.test(sourceHash)) {
    throw new Error("Calendar diagnostic context is invalid.");
  }
  return withUtcConsistentRead(pool, async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>(`SELECT
      status, attempt_count, max_attempts, created_at_utc, updated_at_utc, delivered_at_utc, last_error_code,
      CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(payload, '$.sourceHash')) = ? THEN 1 ELSE 0 END AS matches_current_source
      FROM outbox_event WHERE event_type = ? AND schema_version = 1
        AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.configurationId')) = ?
      ORDER BY created_at_utc DESC, id DESC LIMIT 1`,
    [sourceHash, GOOGLE_CALENDAR_SYNC_EVENT_TYPE, configurationId]);
    const [success] = await connection.execute<RowDataPacket[]>(`SELECT MAX(delivered_at_utc) AS last_successful_at_utc
      FROM outbox_event WHERE event_type = ? AND schema_version = 1 AND BINARY status = 'delivered'
        AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.configurationId')) = ?`,
    [GOOGLE_CALENDAR_SYNC_EVENT_TYPE, configurationId]);
    if (rows.length > 1 || success.length !== 1) throw new Error("Calendar diagnostic history is invalid.");
    const row = rows[0];
    if (row && ![0, 1].includes(Number(row.matches_current_source))) throw new Error("Calendar diagnostic history is invalid.");
    return calendarDiagnosticsHistorySchema.parse({
      latest: row ? {
        status: row.status, attemptCount: Number(row.attempt_count), maxAttempts: Number(row.max_attempts),
        createdAtUtc: timestamp(row.created_at_utc), updatedAtUtc: timestamp(row.updated_at_utc),
        deliveredAtUtc: timestamp(row.delivered_at_utc),
        lastErrorCode: row.last_error_code === null ? null
          : errorCodes.includes(row.last_error_code) ? row.last_error_code : "unexpected_error",
        matchesCurrentSource: Number(row.matches_current_source) === 1,
      } : null,
      lastSuccessfulAtUtc: timestamp(success[0].last_successful_at_utc),
    });
  });
}
