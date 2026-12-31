import "server-only";
import { createHash } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";
import { assertCanonicalUuid } from "@/platform/validation/canonical-identifiers";

export const MAX_GOOGLE_CALENDAR_SOURCE_VISITS = 10_000;

export type CalendarSourceVisit = Readonly<{
  visitId: string;
  customerName: string;
  locationLabel: string | null;
  startsAtUtc: string | null;
  durationMinutes: number | null;
  resolutionStatus: "planned" | "makeup_pending" | "completed" | "cancelled_by_agreement";
  sourceActive: boolean;
  revision: string;
}>;

export type CalendarSourceSnapshot = Readonly<{
  complete: true;
  visits: readonly CalendarSourceVisit[];
  sourceHash: string;
}>;

export function calendarIsoInstant(value: string | Date): string {
  const original = value instanceof Date ? value.toISOString() : value;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/u.test(original)
    ? original.replace(" ", "T") + "Z" : original;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(iso)) throw new Error("Calendar source instant is invalid.");
  const instant = new Date(iso);
  if (!Number.isFinite(instant.getTime()) || instant.getUTCFullYear() < 1000 || instant.getUTCFullYear() > 9999
    || instant.toISOString().slice(0, 19) !== iso.slice(0, 19)) throw new Error("Calendar source instant is invalid.");
  return instant.toISOString();
}

export function calendarSourceSnapshot(visits: readonly CalendarSourceVisit[]): CalendarSourceSnapshot {
  if (visits.length > MAX_GOOGLE_CALENDAR_SOURCE_VISITS) throw new Error("Calendar source snapshot is incomplete.");
  const sorted = [...visits].sort((a, b) => a.visitId.localeCompare(b.visitId));
  const identities = new Set<string>();
  for (const visit of sorted) {
    assertCanonicalUuid(visit.visitId);
    if (identities.has(visit.visitId) || typeof visit.sourceActive !== "boolean"
      || !["planned", "makeup_pending", "completed", "cancelled_by_agreement"].includes(visit.resolutionStatus)
      || typeof visit.revision !== "string" || !visit.revision || visit.revision.length > 160
      || typeof visit.customerName !== "string" || !visit.customerName.trim() || visit.customerName.length > 191
      || (visit.locationLabel !== null && (typeof visit.locationLabel !== "string" || visit.locationLabel.length > 191))
      || (visit.startsAtUtc === null) !== (visit.durationMinutes === null)
      || (visit.durationMinutes !== null && (!Number.isInteger(visit.durationMinutes) || visit.durationMinutes < 15 || visit.durationMinutes > 720))) {
      throw new Error("Calendar source snapshot is invalid.");
    }
    identities.add(visit.visitId);
    if (visit.startsAtUtc !== null) calendarIsoInstant(visit.startsAtUtc);
  }
  return { complete: true, visits: sorted,
    sourceHash: createHash("sha256").update(JSON.stringify(sorted)).digest("hex") };
}

export async function readCalendarSourceSnapshot(connection: PoolConnection): Promise<CalendarSourceSnapshot> {
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT
    visit.id AS visit_id, visit.internal_planned_at_utc AS starts_at_utc,
    visit.internal_duration_minutes AS duration_minutes, visit.location_label,
    visit.resolution_status, DATE_FORMAT(visit.updated_at_utc, '%Y-%m-%dT%H:%i:%s.%fZ') AS visit_revision,
    contract.id AS contract_id, contract.version AS contract_version,
    customer.id AS customer_id, customer.display_name AS customer_name, customer.version AS customer_version,
    contract.project_id AS linked_project_id, project.id AS project_id, project.version AS project_version,
    CASE WHEN contract.archived_at_utc IS NULL AND BINARY contract.status = 'active'
      AND customer.archived_at_utc IS NULL AND BINARY customer.status = 'active'
      AND (contract.project_id IS NULL OR (project.id IS NOT NULL AND project.archived_at_utc IS NULL
        AND BINARY project.status IN ('planned', 'active'))) THEN 1 ELSE 0 END AS source_active
    FROM monthly_visit_commitment visit
    LEFT JOIN consulting_contract contract ON contract.id = visit.contract_id
    LEFT JOIN customer ON customer.id = contract.customer_id
    LEFT JOIN project ON project.id = contract.project_id
    ORDER BY visit.id LIMIT ${MAX_GOOGLE_CALENDAR_SOURCE_VISITS + 1}`);
  if (rows.length > MAX_GOOGLE_CALENDAR_SOURCE_VISITS) throw new Error("Calendar source snapshot is incomplete.");
  return calendarSourceSnapshot(rows.map((row) => {
    if (!row.contract_id || !row.customer_id || (row.linked_project_id !== null && !row.project_id)
      || !Number.isInteger(Number(row.contract_version)) || Number(row.contract_version) < 1
      || !Number.isInteger(Number(row.customer_version)) || Number(row.customer_version) < 1
      || ![0, 1].includes(Number(row.source_active))
      || (row.project_id && (!Number.isInteger(Number(row.project_version)) || Number(row.project_version) < 1))) {
      throw new Error("Calendar source references are invalid.");
    }
    return { visitId: String(row.visit_id), customerName: String(row.customer_name),
      locationLabel: row.location_label === null ? null : String(row.location_label),
      startsAtUtc: row.starts_at_utc === null ? null : calendarIsoInstant(row.starts_at_utc),
      durationMinutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
      resolutionStatus: row.resolution_status, sourceActive: Number(row.source_active) === 1,
      // Parent revisions fence same-hour A->B->A renames/archive changes too.
      revision: `${row.visit_revision}:${row.contract_version}:${row.customer_version}:${row.project_version ?? 0}` };
  }));
}

export async function getCalendarSourceSnapshot(pool: Pool): Promise<CalendarSourceSnapshot> {
  return withUtcConsistentRead(pool, readCalendarSourceSnapshot);
}

export type CalendarOutboxState = Readonly<{
  status: "pending" | "retry" | "leased" | "delivered" | "dead_letter";
  deliveredAtUtc: string | null;
}>;

export async function readCurrentCalendarOutboxState(connection: PoolConnection, configurationId: string,
  sourceHash: string, eventType: string): Promise<CalendarOutboxState | null> {
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT status, delivered_at_utc
    FROM outbox_event WHERE event_type = ? AND schema_version = 1
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.configurationId')) = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.sourceHash')) = ?
    ORDER BY created_at_utc DESC, id DESC LIMIT 1`, [eventType, configurationId, sourceHash]);
  if (!rows.length) return null;
  const row = rows[0];
  if (!["pending", "retry", "leased", "delivered", "dead_letter"].includes(String(row.status))) throw new Error("Calendar synchronization state is invalid.");
  return { status: row.status, deliveredAtUtc: row.delivered_at_utc == null ? null : calendarIsoInstant(row.delivered_at_utc) };
}
