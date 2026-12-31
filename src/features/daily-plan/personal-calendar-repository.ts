import "server-only";

import type { PoolConnection, RowDataPacket } from "mysql2/promise";

import type { PersonalCalendarVisit } from "./personal-calendar";
import type { DailyAgendaRange } from "./service";

type PersonalVisitRow = RowDataPacket & {
  created_at_utc: string | Date;
  customer_name: string;
  internal_duration_minutes: number;
  internal_planned_at_utc: string | Date;
  location_label: string | null;
  resolution_status: "planned" | "makeup_pending";
  updated_at_utc: string | Date;
  visit_id: string;
};

function canonicalUtc(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export async function listPersonalCalendarVisits(
  connection: PoolConnection,
  range: DailyAgendaRange,
  customerId?: string,
  location?: string,
): Promise<readonly PersonalCalendarVisit[]> {
  const parameters: string[] = [range.startDate, range.endDate];
  const filters: string[] = [];
  if (customerId !== undefined) { filters.push("AND customer.id = ?"); parameters.push(customerId); }
  if (location !== undefined) { filters.push("AND BINARY visit.location_label = BINARY ?"); parameters.push(location); }
  const [rows] = await connection.execute<PersonalVisitRow[]>(
    `SELECT visit.id AS visit_id, customer.display_name AS customer_name,
            visit.internal_planned_at_utc, visit.internal_duration_minutes,
            visit.location_label, visit.resolution_status,
            visit.created_at_utc, visit.updated_at_utc
       FROM monthly_visit_commitment AS visit
       INNER JOIN consulting_contract AS contract ON contract.id = visit.contract_id
       INNER JOIN customer ON customer.id = contract.customer_id
      WHERE visit.committed_on BETWEEN ? AND ?
        AND visit.internal_planned_at_utc IS NOT NULL
        AND visit.internal_duration_minutes BETWEEN 15 AND 720
        AND BINARY visit.resolution_status IN (BINARY 'planned', BINARY 'makeup_pending')
        AND contract.archived_at_utc IS NULL AND BINARY contract.status = BINARY 'active'
        AND customer.archived_at_utc IS NULL AND BINARY customer.status = BINARY 'active'
        ${filters.join("\n        ")}
      ORDER BY visit.internal_planned_at_utc ASC, visit.id ASC
      LIMIT 1001`,
    parameters,
  );
  if (rows.length > 1000) throw new Error("Personal calendar range has too many visits.");
  return rows.map((row) => ({
    createdAtUtc: canonicalUtc(row.created_at_utc), customerName: row.customer_name,
    durationMinutes: row.internal_duration_minutes, locationLabel: row.location_label,
    resolutionStatus: row.resolution_status, startsAtUtc: canonicalUtc(row.internal_planned_at_utc),
    updatedAtUtc: canonicalUtc(row.updated_at_utc), visitId: row.visit_id,
  }));
}
