import "server-only";
import { createHash } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import type { OutboxAdapter } from "@/platform/outbox/dispatcher";
import { createGoogleCalendarClient } from "./client";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE, GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION,
  googleCalendarSyncPayloadSchema, type GoogleCalendarSyncPayload } from "./sync-outbox";
import { calendarIsoInstant, calendarSourceSnapshot, getCalendarSourceSnapshot,
  type CalendarSourceSnapshot, type CalendarSourceVisit } from "./sync-repository";
import { isGoogleCalendarPrimaryPool } from "./sync-service";
import { recordGoogleCalendarVerified } from "./health-monitor";
import type { GoogleCalendarClient, GoogleCalendarEnvironment, GoogleCalendarEvent, GoogleCalendarEventBody } from "./types";

export const GOOGLE_CALENDAR_MANAGED_MARKER = "visit-v1";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const IMPORTED_UID = new RegExp(`^visit-default-(${UUID})@portal\\.muhendiskafasi\\.com\\.tr$`, "u");
const DESCRIPTION = "Portal Pusula tarafından güncellenen kişisel ziyaret programı.";

export const GOOGLE_CALENDAR_SYNC_ERROR_CODES = [
  "sync_failed", "source_incomplete", "source_invalid", "source_changed", "destination_incomplete",
  "managed_identity_invalid", "managed_marker_conflict", "managed_event_invalid", "managed_event_recurring",
  "duplicate_event", "duplicate_visit", "event_time_invalid", "event_id_conflict",
] as const;
export type GoogleCalendarSyncErrorCode = (typeof GOOGLE_CALENDAR_SYNC_ERROR_CODES)[number];

export class GoogleCalendarSyncError extends Error {
  constructor(readonly code: GoogleCalendarSyncErrorCode = "sync_failed") {
    super("Google Calendar synchronization failed safely."); this.name = "GoogleCalendarSyncError";
  }
}

export function portalCalendarVisitUid(visitId: string): string {
  return `visit-default-${visitId}@portal.muhendiskafasi.com.tr`;
}

function assertCompleteSnapshot(snapshot: CalendarSourceSnapshot): CalendarSourceSnapshot {
  if (!snapshot || snapshot.complete !== true || !Array.isArray(snapshot.visits)) throw new GoogleCalendarSyncError("source_incomplete");
  let canonical: CalendarSourceSnapshot;
  try { canonical = calendarSourceSnapshot(snapshot.visits); }
  catch { throw new GoogleCalendarSyncError("source_invalid"); }
  if (canonical.sourceHash !== snapshot.sourceHash) throw new GoogleCalendarSyncError("source_changed");
  return canonical;
}

function managedVisitId(event: GoogleCalendarEvent): string | null {
  const tags = event.extendedProperties?.private;
  if (tags?.portalPusulaManaged !== GOOGLE_CALENDAR_MANAGED_MARKER || tags.portalWorkspace !== "default") return null;
  const id = tags.portalVisitId;
  if (!id || !new RegExp(`^${UUID}$`, "u").test(id) || tags.portalVisitUid !== portalCalendarVisitUid(id)) throw new GoogleCalendarSyncError("managed_identity_invalid");
  return id;
}

function legacyVisitId(event: GoogleCalendarEvent, source: ReadonlyMap<string, CalendarSourceVisit>): string | null {
  // An unknown/missing source UUID never becomes owned merely because an
  // arbitrary personal event uses our textual UID prefix.
  const id = IMPORTED_UID.exec(event.iCalUID ?? "")?.[1];
  if (!id || !source.has(id)) return null;
  if (event.extendedProperties?.private?.portalPusulaManaged !== undefined) throw new GoogleCalendarSyncError("managed_marker_conflict");
  return id;
}

function assertOrdinaryEvent(event: GoogleCalendarEvent): void {
  if (!event.id || !event.etag || event.status === "cancelled") throw new GoogleCalendarSyncError("managed_event_invalid");
  if (event.recurringEventId || (event.recurrence !== undefined && event.recurrence.length > 0)) {
    throw new GoogleCalendarSyncError("managed_event_recurring");
  }
}

type SourceDisposition = "upsert" | "retain" | "delete";
function sourceDisposition(visit: CalendarSourceVisit | undefined): SourceDisposition {
  if (!visit || visit.resolutionStatus === "cancelled_by_agreement") return "delete";
  // Completing a visit is business history, not a request to erase a past
  // calendar appointment. Retain completed records even after parent archive.
  if (visit.resolutionStatus === "completed") return "retain";
  if (visit.startsAtUtc === null || visit.durationMinutes === null) return "delete";
  return visit.sourceActive ? "upsert" : "delete";
}

function googleInstant(value: string | undefined): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) throw new GoogleCalendarSyncError("event_time_invalid");
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1000 || date.getUTCFullYear() > 9999) throw new GoogleCalendarSyncError("event_time_invalid");
  return date.toISOString();
}

function eventBody(visit: CalendarSourceVisit, configurationId: string, previous?: GoogleCalendarEvent,
  preserveExistingTimes = false): GoogleCalendarEventBody {
  const start = preserveExistingTimes ? googleInstant(previous?.start?.dateTime) : calendarIsoInstant(visit.startsAtUtc!);
  const end = preserveExistingTimes ? googleInstant(previous?.end?.dateTime)
    : new Date(Date.parse(start) + visit.durationMinutes! * 60_000).toISOString();
  if (Date.parse(end) <= Date.parse(start)) throw new GoogleCalendarSyncError("event_time_invalid");
  const fields = { summary: `${visit.customerName} ziyareti`, description: DESCRIPTION, location: visit.locationLabel ?? "",
    start: { dateTime: start, timeZone: "Europe/Istanbul" as const }, end: { dateTime: end, timeZone: "Europe/Istanbul" as const },
    visibility: "private" as const, status: "confirmed" as const, transparency: "opaque" as const,
    reminders: { useDefault: false as const, overrides: [{ method: "popup" as const, minutes: 60 }, { method: "popup" as const, minutes: 15 }] } };
  const fingerprint = createHash("sha256").update(JSON.stringify({ fields, revision: visit.revision })).digest("hex");
  return { ...fields, extendedProperties: { private: { ...previous?.extendedProperties?.private,
    portalPusulaManaged: GOOGLE_CALENDAR_MANAGED_MARKER, portalWorkspace: "default", portalVisitId: visit.visitId,
    portalVisitUid: portalCalendarVisitUid(visit.visitId), portalSourceHash: fingerprint, portalConfigurationId: configurationId } } };
}

function bodyAlreadyMatches(event: GoogleCalendarEvent, body: GoogleCalendarEventBody): boolean {
  try {
    const reminders = event.reminders?.overrides ?? [];
    // Google can omit these documented defaults from an otherwise unchanged
    // event. Requiring explicit values would repeat every PATCH on each retry.
    const status = event.status === undefined ? "confirmed" : event.status;
    const transparency = event.transparency === undefined ? "opaque" : event.transparency;
    return event.summary === body.summary && event.description === body.description && (event.location ?? "") === body.location
      && googleInstant(event.start?.dateTime) === body.start.dateTime && googleInstant(event.end?.dateTime) === body.end.dateTime
      && event.visibility === "private" && status === "confirmed" && transparency === "opaque"
      && event.reminders?.useDefault === false && reminders.length === 2
      && reminders.every((item) => item.method === "popup")
      && [...reminders].map((item) => item.minutes).sort((a, b) => a - b).join(",") === "15,60"
      && Object.entries(body.extendedProperties.private).every(([key, value]) => event.extendedProperties?.private?.[key] === value);
  } catch { return false; }
}

export function deterministicCalendarEventId(payload: GoogleCalendarSyncPayload, visitId: string): string {
  // A new source generation/hour avoids Google's deleted-ID tombstones, while
  // retries of the same operation keep the same ID after a lost response.
  return createHash("sha256").update(`${payload.configurationId}:${visitId}:${payload.sourceHash}:${payload.hourBucket}`).digest("hex");
}

export type GoogleCalendarSyncOperation = Readonly<
  { kind: "insert"; visitId: string; id: string; body: GoogleCalendarEventBody }
  | { kind: "update"; visitId: string; event: GoogleCalendarEvent; body: GoogleCalendarEventBody }
  | { kind: "delete"; visitId: string; event: GoogleCalendarEvent; adoptBody?: GoogleCalendarEventBody }
>;

export function planGoogleCalendarSync(snapshot: CalendarSourceSnapshot, events: readonly GoogleCalendarEvent[],
  payload: GoogleCalendarSyncPayload): readonly GoogleCalendarSyncOperation[] {
  const source = assertCompleteSnapshot(snapshot);
  if (source.sourceHash !== payload.sourceHash || source.visits.length !== payload.sourceCount) throw new GoogleCalendarSyncError("source_changed");
  if (events.length > 10_000) throw new GoogleCalendarSyncError("destination_incomplete");
  const byId = new Map(source.visits.map((visit) => [visit.visitId, visit]));
  const existing = new Map<string, { event: GoogleCalendarEvent; managed: boolean }>();
  const eventIds = new Set<string>();
  for (const event of events) {
    if (eventIds.has(event.id)) throw new GoogleCalendarSyncError("duplicate_event");
    eventIds.add(event.id);
    const managed = managedVisitId(event);
    const visitId = managed ?? legacyVisitId(event, byId);
    if (visitId === null) continue;
    assertOrdinaryEvent(event);
    if (existing.has(visitId)) throw new GoogleCalendarSyncError("duplicate_visit");
    existing.set(visitId, { event, managed: managed !== null });
  }
  const operations: GoogleCalendarSyncOperation[] = [];
  for (const visit of source.visits) {
    const prior = existing.get(visit.visitId);
    const disposition = sourceDisposition(visit);
    if (disposition === "retain") continue;
    if (disposition === "delete") {
      if (prior) operations.push({ kind: "delete", visitId: visit.visitId, event: prior.event,
        ...(prior.managed ? {} : { adoptBody: eventBody(visit, payload.configurationId, prior.event, visit.startsAtUtc === null) }) });
      continue;
    }
    const body = eventBody(visit, payload.configurationId, prior?.event);
    if (prior) {
      if (!bodyAlreadyMatches(prior.event, body)) operations.push({ kind: "update", visitId: visit.visitId, event: prior.event, body });
    } else {
      const id = deterministicCalendarEventId(payload, visit.visitId);
      if (eventIds.has(id)) throw new GoogleCalendarSyncError("event_id_conflict");
      operations.push({ kind: "insert", visitId: visit.visitId, id, body });
    }
  }
  for (const [visitId, prior] of existing) {
    if (!byId.has(visitId) && prior.managed) operations.push({ kind: "delete", visitId, event: prior.event });
  }
  // Updates/insertions precede removals; no deletion starts until the entire
  // authoritative source and complete destination listing were validated.
  return [...operations.filter((item) => item.kind !== "delete"), ...operations.filter((item) => item.kind === "delete")];
}

type SyncAdapterDependencies = Readonly<{
  pool: Pool;
  getEnvironment?: () => GoogleCalendarEnvironment;
  primaryPoolMatches?: () => boolean;
  readSnapshot?: () => Promise<CalendarSourceSnapshot>;
  createClient?: (environment: Extract<GoogleCalendarEnvironment, { enabled: true }>) => GoogleCalendarClient;
  recordVerified?: (context: Readonly<{ configurationId: string; sourceHash: string }>, now: Date) => Promise<void>;
}>;

export function createGoogleCalendarSyncOutboxAdapter(dependencies: SyncAdapterDependencies): OutboxAdapter {
  const getEnvironment = dependencies.getEnvironment ?? getGoogleCalendarEnvironment;
  const primaryPoolMatches = dependencies.primaryPoolMatches ?? (() => isGoogleCalendarPrimaryPool(dependencies.pool));
  const readSnapshot = dependencies.readSnapshot ?? (() => getCalendarSourceSnapshot(dependencies.pool));
  const createClient = dependencies.createClient ?? ((environment) => createGoogleCalendarClient({ environment }));
  const recordVerified = dependencies.recordVerified ?? ((context, now) => recordGoogleCalendarVerified(dependencies.pool, context, now));
  return { async deliver(delivery, signal) {
    try {
      if (delivery.eventType !== GOOGLE_CALENDAR_SYNC_EVENT_TYPE || delivery.schemaVersion !== GOOGLE_CALENDAR_SYNC_SCHEMA_VERSION) throw new GoogleCalendarSyncError();
      const environment = getEnvironment();
      // Disabled work is not silently recorded as a successful synchronization.
      if (!environment.enabled) throw new GoogleCalendarSyncError();
      const payload = googleCalendarSyncPayloadSchema.parse(delivery.payload);
      if (payload.configurationId !== environment.configurationId) return;
      if (!primaryPoolMatches()) throw new GoogleCalendarSyncError();
      const assertRunning = () => { if (signal?.aborted) throw new GoogleCalendarSyncError(); };
      assertRunning();
      const snapshot = assertCompleteSnapshot(await readSnapshot());
      // Source changes enqueue their own generation. A stale generation can
      // finish harmlessly; public status always checks the CURRENT source hash.
      if (snapshot.sourceHash !== payload.sourceHash || snapshot.visits.length !== payload.sourceCount) return;
      const client = createClient(environment);
      const events = await client.listEvents(signal);
      assertRunning();
      const assertSourceCurrent = async () => {
        assertRunning();
        const current = assertCompleteSnapshot(await readSnapshot());
        if (current.sourceHash !== snapshot.sourceHash) throw new GoogleCalendarSyncError();
        assertRunning();
      };
      await assertSourceCurrent();
      const plan = planGoogleCalendarSync(snapshot, events, payload);
      for (const operation of plan) {
        await assertSourceCurrent();
        if (operation.kind === "insert") await client.insertEvent(operation.id, operation.body, signal);
        else if (operation.kind === "update") await client.updateEvent(operation.event.id, operation.body, operation.event.etag, signal);
        else {
          // Cancellation, unscheduling and deletion are checked again directly
          // before destructive work, including after a legacy adoption request.
          let target = operation.event;
          if (operation.adoptBody) {
            target = await client.updateEvent(target.id, operation.adoptBody, target.etag, signal);
            if (target.id !== operation.event.id || managedVisitId(target) !== operation.visitId) throw new GoogleCalendarSyncError();
            assertOrdinaryEvent(target);
            await assertSourceCurrent();
          }
          await client.deleteEvent(target.id, target.etag, signal);
        }
      }
      await assertSourceCurrent();
      // Only a complete Google reconciliation earns this receipt. Stale queue
      // generations intentionally return above without marking health good.
      await recordVerified({ configurationId: payload.configurationId, sourceHash: payload.sourceHash }, new Date());
    } catch { throw new GoogleCalendarSyncError(); }
  } };
}
