import "server-only";

import { randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { calendarIsoInstant } from "./sync-repository";

export const GOOGLE_CALENDAR_HEALTH_EVENT_TYPE = "google_calendar.health.v1";
export const GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE = "google_calendar.verified.v1";
export const GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE = "google_calendar.health.accepted.v1";
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine(value => Number.isFinite(Date.parse(value)));

export const googleCalendarVerifiedSchema = z.object({
  configurationId: digest, sourceHash: digest, verifiedAtUtc: instant,
}).strict();
export type GoogleCalendarVerified = z.infer<typeof googleCalendarVerifiedSchema>;
export const googleCalendarHealthAcceptedSchema = z.object({
  configurationId: digest, incidentId: z.uuid(), subscriptionId: z.uuid(), recipientAccountId: z.uuid(),
  credentialVersion: z.number().int().positive(), acceptedAtUtc: instant,
}).strict();
export type GoogleCalendarHealthAccepted = z.infer<typeof googleCalendarHealthAcceptedSchema>;

export const googleCalendarHealthStateSchema = z.object({
  configurationId: digest, phase: z.enum(["healthy", "warning"]), incidentId: z.uuid().nullable(),
  openedAtUtc: instant.nullable(), firstSeenAtUtc: instant, lastTransitionAtUtc: instant,
  lastCheckedAtUtc: instant, activeDevices: z.number().int().min(0).max(100),
}).strict().superRefine((state, context) => {
  if ((state.incidentId === null) !== (state.openedAtUtc === null)
    || (state.phase === "warning" && state.incidentId === null)
    || Date.parse(state.firstSeenAtUtc) > Date.parse(state.lastCheckedAtUtc)
    || Date.parse(state.lastTransitionAtUtc) > Date.parse(state.lastCheckedAtUtc)
    || (state.openedAtUtc !== null && Date.parse(state.openedAtUtc) > Date.parse(state.lastTransitionAtUtc))) {
    context.addIssue({ code: "custom", message: "Calendar health state is invalid." });
  }
});
export type GoogleCalendarHealthState = z.infer<typeof googleCalendarHealthStateSchema>;

function key(kind: "state" | "verified", configurationId: string): string {
  digest.parse(configurationId);
  return kind === "state" ? `gcal-health-state:${configurationId}` : `gcal-verified:${configurationId}`;
}

function parseJson(value: unknown): unknown {
  try { return typeof value === "string" ? JSON.parse(value) : value; }
  catch { throw new Error("Calendar health receipt is invalid."); }
}

async function readReceipt(connection: PoolConnection, receiptKey: string, eventType: string, lock = false): Promise<unknown | null> {
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT event_type, schema_version, status, payload
    FROM outbox_event WHERE idempotency_key = ? LIMIT 1${lock ? " FOR UPDATE" : ""}`, [receiptKey]);
  if (!rows.length) return null;
  if (rows.length !== 1 || rows[0].event_type !== eventType || Number(rows[0].schema_version) !== 1 || rows[0].status !== "delivered") {
    throw new Error("Calendar health receipt is invalid.");
  }
  return parseJson(rows[0].payload);
}

async function ensureReceipt(connection: PoolConnection, receiptKey: string, eventType: string, payload: unknown, now: Date): Promise<void> {
  const utc = toUtcDateTime6(now);
  // These are terminal internal receipts, never jobs waiting for an adapter.
  // The unique key serializes first creation before the locked state read.
  await connection.execute(`INSERT INTO outbox_event
    (id, event_type, schema_version, payload, idempotency_key, available_at_utc,
     status, attempt_count, max_attempts, delivered_at_utc, created_at_utc, updated_at_utc)
    VALUES (?, ?, 1, ?, ?, ?, 'delivered', 0, 1, ?, ?, ?)
    ON DUPLICATE KEY UPDATE id = id`, [randomUUID(), eventType, JSON.stringify(payload), receiptKey, utc, utc, utc, utc]);
}

async function updateReceipt(connection: PoolConnection, receiptKey: string, eventType: string, payload: unknown, now: Date): Promise<void> {
  const utc = toUtcDateTime6(now);
  const [result] = await connection.execute<ResultSetHeader>(`UPDATE outbox_event SET payload = ?, updated_at_utc = ?, delivered_at_utc = ?
    WHERE idempotency_key = ? AND event_type = ? AND schema_version = 1 AND BINARY status = 'delivered'`,
  [JSON.stringify(payload), utc, utc, receiptKey, eventType]);
  if (result.affectedRows !== 1) throw new Error("Calendar health receipt update failed.");
}

export async function readGoogleCalendarVerified(connection: PoolConnection, configurationId: string): Promise<GoogleCalendarVerified | null> {
  const value = await readReceipt(connection, key("verified", configurationId), GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE);
  if (value === null) return null;
  const receipt = googleCalendarVerifiedSchema.parse(value);
  if (receipt.configurationId !== configurationId) throw new Error("Calendar verified context is invalid.");
  return receipt;
}

export async function storeGoogleCalendarVerified(connection: PoolConnection, input: GoogleCalendarVerified, now: Date): Promise<void> {
  const receipt = googleCalendarVerifiedSchema.parse(input);
  const receiptKey = key("verified", receipt.configurationId);
  await ensureReceipt(connection, receiptKey, GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, receipt, now);
  const previous = googleCalendarVerifiedSchema.parse(await readReceipt(connection, receiptKey, GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, true));
  if (previous.configurationId !== receipt.configurationId || Date.parse(previous.verifiedAtUtc) > Date.parse(receipt.verifiedAtUtc)) {
    throw new Error("Calendar verified receipt cannot move backwards.");
  }
  await updateReceipt(connection, receiptKey, GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, receipt, now);
}

export async function readGoogleCalendarHealthState(connection: PoolConnection, configurationId: string): Promise<GoogleCalendarHealthState | null> {
  const value = await readReceipt(connection, key("state", configurationId), GOOGLE_CALENDAR_HEALTH_EVENT_TYPE);
  if (value === null) return null;
  const state = googleCalendarHealthStateSchema.parse(value);
  if (state.configurationId !== configurationId) throw new Error("Calendar health context is invalid.");
  return state;
}

export async function lockGoogleCalendarHealthState(connection: PoolConnection, configurationId: string, now: Date): Promise<GoogleCalendarHealthState> {
  const iso = now.toISOString();
  const initial = googleCalendarHealthStateSchema.parse({ configurationId, phase: "healthy", incidentId: null,
    openedAtUtc: null, firstSeenAtUtc: iso, lastTransitionAtUtc: iso, lastCheckedAtUtc: iso, activeDevices: 0 });
  await ensureReceipt(connection, key("state", configurationId), GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, initial, now);
  const state = googleCalendarHealthStateSchema.parse(await readReceipt(connection, key("state", configurationId), GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, true));
  if (state.configurationId !== configurationId || Date.parse(state.lastCheckedAtUtc) > now.getTime()) throw new Error("Calendar health clock is invalid.");
  return state;
}

export async function storeGoogleCalendarHealthState(connection: PoolConnection, state: GoogleCalendarHealthState, now: Date): Promise<void> {
  const value = googleCalendarHealthStateSchema.parse(state);
  await updateReceipt(connection, key("state", value.configurationId), GOOGLE_CALENDAR_HEALTH_EVENT_TYPE, value, now);
}

export async function readLatestKnownCalendarConfiguration(connection: PoolConnection): Promise<string | null> {
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT event_type, payload FROM outbox_event
    WHERE event_type IN (?, ?) AND schema_version = 1 AND BINARY status = 'delivered'
    ORDER BY updated_at_utc DESC, id DESC LIMIT 1`, [GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE, GOOGLE_CALENDAR_HEALTH_EVENT_TYPE]);
  if (!rows.length) return null;
  const value = parseJson(rows[0].payload);
  return rows[0].event_type === GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE
    ? googleCalendarVerifiedSchema.parse(value).configurationId : googleCalendarHealthStateSchema.parse(value).configurationId;
}

export type CalendarHealthJob = Readonly<{ status: "pending" | "retry" | "leased" | "delivered" | "dead_letter"; createdAtUtc: string; updatedAtUtc: string }>;
export async function readCurrentCalendarHealthJob(connection: PoolConnection, configurationId: string, sourceHash: string): Promise<CalendarHealthJob | null> {
  digest.parse(configurationId); digest.parse(sourceHash);
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT status,
    DATE_FORMAT(created_at_utc, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at_utc,
    DATE_FORMAT(updated_at_utc, '%Y-%m-%dT%H:%i:%s.%fZ') AS updated_at_utc
    FROM outbox_event WHERE event_type = 'google_calendar.sync' AND schema_version = 1
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.configurationId')) = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.sourceHash')) = ?
    ORDER BY created_at_utc DESC, id DESC LIMIT 1`, [configurationId, sourceHash]);
  if (!rows.length) return null;
  const status = z.enum(["pending", "retry", "leased", "delivered", "dead_letter"]).parse(rows[0].status);
  return { status, createdAtUtc: calendarIsoInstant(rows[0].created_at_utc), updatedAtUtc: calendarIsoInstant(rows[0].updated_at_utc) };
}

export async function storeCalendarHealthAccepted(connection: PoolConnection, input: GoogleCalendarHealthAccepted, now: Date): Promise<void> {
  const receipt = googleCalendarHealthAcceptedSchema.parse(input);
  const receiptKey = `gcal-health-accepted:${receipt.configurationId}:${receipt.incidentId}:${receipt.subscriptionId}`;
  await ensureReceipt(connection, receiptKey, GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE, receipt, now);
  const previous = googleCalendarHealthAcceptedSchema.parse(await readReceipt(connection, receiptKey, GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE, true));
  if (previous.configurationId !== receipt.configurationId || previous.incidentId !== receipt.incidentId
    || previous.subscriptionId !== receipt.subscriptionId || previous.recipientAccountId !== receipt.recipientAccountId
    || previous.credentialVersion !== receipt.credentialVersion) throw new Error("Calendar health acceptance context is invalid.");
}

export async function readCalendarHealthAcceptedRecipients(connection: PoolConnection, configurationId: string, incidentId: string): Promise<Set<string>> {
  digest.parse(configurationId); z.uuid().parse(incidentId);
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT
    JSON_UNQUOTE(JSON_EXTRACT(payload, '$.subscriptionId')) AS device_id,
    JSON_UNQUOTE(JSON_EXTRACT(payload, '$.recipientAccountId')) AS account_id,
    JSON_UNQUOTE(JSON_EXTRACT(payload, '$.credentialVersion')) AS credential_version
    FROM outbox_event WHERE event_type = ? AND schema_version = 1 AND BINARY status = 'delivered'
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.configurationId')) = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.incidentId')) = ?
    LIMIT 1001`, [GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE, configurationId, incidentId]);
  if (rows.length > 1000) throw new Error("Calendar health recipient history is too large.");
  return new Set(rows.map(row => `${z.uuid().parse(row.device_id)}:${z.uuid().parse(row.account_id)}:${z.number().int().positive().parse(Number(row.credential_version))}`));
}

export async function readCalendarHealthDeliveryCounts(connection: PoolConnection, configurationId: string, incidentId: string,
  owner?: Readonly<{ userAccountId: string; credentialVersion: number }>): Promise<Readonly<{ warningQueued: number; recoveryQueued: number }>> {
  digest.parse(configurationId); z.uuid().parse(incidentId);
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT
    SUM(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(payload, '$.calendarHealth.phase')) = 'warning' THEN 1 ELSE 0 END) AS warnings,
    SUM(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(payload, '$.calendarHealth.phase')) = 'recovery' THEN 1 ELSE 0 END) AS recoveries
    FROM outbox_event WHERE event_type = 'push.send.v1' AND schema_version = 1
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.calendarHealth.configurationId')) = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.calendarHealth.incidentId')) = ?${owner
    ? " AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.recipientAccountId')) = ? AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.credentialVersion')) = ?" : ""}`,
  [configurationId, incidentId, ...(owner ? [z.uuid().parse(owner.userAccountId), String(z.number().int().positive().parse(owner.credentialVersion))] : [])]);
  return { warningQueued: Number(rows[0].warnings ?? 0), recoveryQueued: Number(rows[0].recoveries ?? 0) };
}
