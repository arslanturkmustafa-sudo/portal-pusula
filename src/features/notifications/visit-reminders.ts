import "server-only";

import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";

import { pushNotificationsEnabled } from "@/platform/config/push-env";
import { withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { enqueuePushDelivery } from "@/platform/push/outbox-push";
import { listActivePushSubscriptionsForWorkspace } from "@/platform/push/subscription-service";

export const VISIT_REMINDER_LEAD_MINUTES = [60, 15] as const;

type TimedVisit = Readonly<{ id: string; startsAtUtc: string }>;
type Device = Readonly<{
  id: string;
  userAccountId: string;
  credentialVersion: number;
  createdAtUtc: string;
}>;

export function utcInstant(value: string): Date {
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/u.test(value)
    ? value.replace(" ", "T").slice(0, 23) + "Z"
    : value;
  const instant = new Date(normalized);
  if (!Number.isFinite(instant.getTime())) throw new Error("Invalid reminder time.");
  return instant;
}

/** A missed one-hour reminder is superseded by the fifteen-minute reminder. */
export function dueVisitReminder(visit: TimedVisit, now: Date): Readonly<{
  leadMinutes: 60 | 15;
  dueAt: Date;
  expiresAt: Date;
}> | null {
  const start = utcInstant(visit.startsAtUtc);
  const remaining = start.getTime() - now.getTime();
  if (remaining <= 0 || remaining > 60 * 60_000) return null;
  const leadMinutes = remaining > 15 * 60_000 ? 60 : 15;
  return {
    leadMinutes,
    dueAt: new Date(start.getTime() - leadMinutes * 60_000),
    expiresAt: new Date(start.getTime() - (leadMinutes === 60 ? 15 * 60_000 : 0)),
  };
}

export async function enqueueVisitRemindersIfDue(
  pool: Pool,
  now: Date,
  workspaceCode: string,
): Promise<number> {
  if (!pushNotificationsEnabled()) return 0;
  const devices: readonly Device[] = await listActivePushSubscriptionsForWorkspace(workspaceCode);
  if (devices.length === 0) return 0;

  return withUtcTransaction(pool, async (connection) => {
    const [owners] = await connection.execute<RowDataPacket[]>(
      "SELECT id, credential_version FROM user_account WHERE BINARY role = 'owner' AND BINARY status = 'active'",
    );
    const active = new Map(owners.map((owner) => [String(owner.id), Number(owner.credential_version)]));
    const eligible = devices.filter((device) => active.get(device.userAccountId) === device.credentialVersion);
    if (eligible.length === 0) return 0;
    const [visits] = await connection.execute<RowDataPacket[]>(
      `SELECT visit.id, visit.internal_planned_at_utc AS starts_at_utc
         FROM monthly_visit_commitment AS visit
         INNER JOIN consulting_contract AS contract ON contract.id = visit.contract_id
         INNER JOIN customer ON customer.id = contract.customer_id
        WHERE visit.internal_planned_at_utc > ? AND visit.internal_planned_at_utc <= ?
          AND BINARY visit.resolution_status IN ('planned', 'makeup_pending')
          AND contract.archived_at_utc IS NULL AND BINARY contract.status = 'active'
          AND customer.archived_at_utc IS NULL AND BINARY customer.status = 'active'
        ORDER BY visit.internal_planned_at_utc, visit.id
        LIMIT 100`,
      [toUtcDateTime6(now), toUtcDateTime6(new Date(now.getTime() + 60 * 60_000))],
    );
    let count = 0;
    for (const row of visits) {
      const visit = { id: String(row.id), startsAtUtc: String(row.starts_at_utc) };
      const reminder = dueVisitReminder(visit, now);
      if (reminder === null) continue;
      const schedule = createHash("sha256").update(utcInstant(visit.startsAtUtc).toISOString()).digest("hex").slice(0, 16);
      const businessDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
      }).format(utcInstant(visit.startsAtUtc));
      for (const device of eligible) {
        // Enrollment does not replay earlier reminders for this device.
        if (utcInstant(device.createdAtUtc).getTime() > reminder.dueAt.getTime()) continue;
        const tag = `visit-${visit.id}-${schedule}-${reminder.leadMinutes}`;
        await enqueuePushDelivery(connection, {
          availableAtUtc: toUtcDateTime6(now),
          idempotencyKey: `visit-push:${visit.id}:${schedule}:${reminder.leadMinutes}:${device.id}`,
          payload: {
            subscriptionId: device.id,
            recipientAccountId: device.userAccountId,
            credentialVersion: device.credentialVersion,
            workspaceCode,
            notification: {
              title: "Program hatırlatması",
              body: "Yaklaşan bir programınız var. Ayrıntılar için Portal Pusula’yı açın.",
              url: `/gunluk-plan?date=${businessDate}&view=day`,
              tag,
              expiresAtUtc: toUtcDateTime6(reminder.expiresAt),
            },
            visit: { id: visit.id, startsAtUtc: toUtcDateTime6(utcInstant(visit.startsAtUtc)), leadMinutes: reminder.leadMinutes },
          },
        });
        count += 1;
      }
    }
    return count;
  });
}
