import "server-only";
import type { PoolConnection } from "mysql2/promise";
import { z } from "zod";
import { enqueueOutboxEvent } from "@/platform/outbox/repository";
import { toUtcDateTime6 } from "@/platform/jobs/time";

export const GOOGLE_CALENDAR_SYNC_EVENT_TYPE = "google_calendar.sync";
export const GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION = 1;
// A new semantic revision also establishes a verified health receipt when an
// older reconciler already acknowledged this hour's source generation.
export const GOOGLE_CALENDAR_SYNC_ENQUEUE_REVISION = "r3";
export const googleCalendarSyncPayloadSchema = z.object({
  workspaceCode: z.literal("default"),
  configurationId: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceHash: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceCount: z.number().int().min(0).max(10_000),
  hourBucket: z.number().int().nonnegative(),
}).strict();

export type GoogleCalendarSyncPayload = z.infer<typeof googleCalendarSyncPayloadSchema>;

export async function enqueueGoogleCalendarSync(connection: PoolConnection, payload: GoogleCalendarSyncPayload, now: Date) {
  const validated = googleCalendarSyncPayloadSchema.parse(payload);
  return enqueueOutboxEvent(connection, {
    availableAtUtc: toUtcDateTime6(now), eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE,
    schemaVersion: GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION, payload: validated, maxAttempts: 5,
    idempotencyKey: `gcal:${GOOGLE_CALENDAR_SYNC_ENQUEUE_REVISION}:${validated.configurationId}:${validated.sourceHash}:${validated.hourBucket}`,
  });
}
