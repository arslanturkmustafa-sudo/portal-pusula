import "server-only";
import type { Pool } from "mysql2/promise";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { registeredMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE, enqueueGoogleCalendarSync } from "./sync-outbox";
import { readCalendarSourceSnapshot, readCurrentCalendarOutboxState } from "./sync-repository";

export function isGoogleCalendarPrimaryPool(pool: Pool): boolean {
  return registeredMySqlPoolDatabase(pool) === getDatabaseProbeEnvironment().DB_NAME;
}

/** True means this configuration is enabled and its current generation is queued, including an idempotent existing event. */
export async function prepareGoogleCalendarSync(pool: Pool, now: Date, workspaceCode = PRIMARY_WORKSPACE_CODE): Promise<boolean> {
  if (workspaceCode !== PRIMARY_WORKSPACE_CODE) return false;
  const environment = getGoogleCalendarEnvironment();
  if (!environment.enabled) return false;
  if (!isGoogleCalendarPrimaryPool(pool) || !Number.isFinite(now.getTime()) || now.getTime() < 0) {
    throw new Error("Google Calendar synchronization context is invalid.");
  }
  return withUtcTransaction(pool, async (connection) => {
    const snapshot = await readCalendarSourceSnapshot(connection);
    await enqueueGoogleCalendarSync(connection, {
      workspaceCode: PRIMARY_WORKSPACE_CODE, configurationId: environment.configurationId,
      sourceHash: snapshot.sourceHash, sourceCount: snapshot.visits.length,
      hourBucket: Math.floor(now.getTime() / 3_600_000),
    }, now);
    return true;
  });
}

export type GoogleCalendarSyncStatus = Readonly<{
  status: "pending" | "synced" | "retrying" | "attention";
  lastSyncedAtUtc: string | null;
}>;

export async function getGoogleCalendarSyncStatus(pool: Pool, configurationId: string): Promise<GoogleCalendarSyncStatus> {
  if (!/^[0-9a-f]{64}$/u.test(configurationId) || !isGoogleCalendarPrimaryPool(pool)) {
    throw new Error("Google Calendar synchronization context is invalid.");
  }
  return withUtcConsistentRead(pool, async (connection) => {
    const snapshot = await readCalendarSourceSnapshot(connection);
    const state = await readCurrentCalendarOutboxState(connection, configurationId, snapshot.sourceHash, GOOGLE_CALENDAR_SYNC_EVENT_TYPE);
    if (!state) return { status: "pending", lastSyncedAtUtc: null };
    if (state.status === "delivered") return { status: state.deliveredAtUtc === null ? "attention" : "synced", lastSyncedAtUtc: state.deliveredAtUtc };
    if (state.status === "dead_letter") return { status: "attention", lastSyncedAtUtc: null };
    return { status: state.status === "retry" ? "retrying" : "pending", lastSyncedAtUtc: null };
  });
}
