import "server-only";

import { randomUUID } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { enqueuePushDelivery, type CalendarHealthPushMetadata } from "@/platform/push/outbox-push";
import { listActivePushSubscriptionsForWorkspace } from "@/platform/push/subscription-service";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";
import { isGoogleCalendarPrimaryPool } from "./sync-service";
import { readCalendarSourceSnapshot } from "./sync-repository";
import { lockGoogleCalendarHealthState, readCalendarHealthAcceptedRecipients, readCalendarHealthDeliveryCounts, readCurrentCalendarHealthJob,
  readGoogleCalendarHealthState, readGoogleCalendarVerified, readLatestKnownCalendarConfiguration,
  storeGoogleCalendarHealthState, storeGoogleCalendarVerified, storeCalendarHealthAccepted,
  type CalendarHealthJob, type GoogleCalendarHealthState, type GoogleCalendarVerified } from "./health-repository";

const STALLED_MS = 10 * 60_000;
const UNVERIFIED_MS = 2 * 60 * 60_000;
const ALERT_TTL_MS = 15 * 60_000;
type Device = Readonly<{ id: string; workspaceCode: string; userAccountId: string; credentialVersion: number }>;
type Context = Readonly<{ configurationId: string; configurationFailed: boolean }>;

async function context(pool: Pool): Promise<Context | null> {
  try {
    const environment = getGoogleCalendarEnvironment();
    return environment.enabled ? { configurationId: environment.configurationId, configurationFailed: false } : null;
  } catch {
    const configurationId = await withUtcConsistentRead(pool, readLatestKnownCalendarConfiguration);
    return configurationId ? { configurationId, configurationFailed: true } : null;
  }
}

export function evaluateCalendarHealth(input: Readonly<{
  state: GoogleCalendarHealthState; verified: GoogleCalendarVerified | null; sourceHash: string | null;
  sourceFailed: boolean; job: CalendarHealthJob | null; now: Date;
}>): Readonly<{ failing: boolean; recovered: boolean }> {
  const { state, verified, sourceHash, sourceFailed, job, now } = input;
  const verifiedAt = verified ? Date.parse(verified.verifiedAtUtc) : null;
  const verifiedCurrent = verified !== null && verified.sourceHash === sourceHash;
  const jobSuperseded = verifiedCurrent && verifiedAt !== null && job !== null && verifiedAt >= Date.parse(job.updatedAtUtc);
  const failing = sourceFailed
    || (verifiedAt !== null ? now.getTime() - verifiedAt >= UNVERIFIED_MS : now.getTime() - Date.parse(state.firstSeenAtUtc) >= UNVERIFIED_MS)
    || (!jobSuperseded && job !== null && (job.status === "dead_letter"
      || (["pending", "retry", "leased"].includes(job.status) && now.getTime() - Date.parse(job.createdAtUtc) >= STALLED_MS)));
  return { failing, recovered: !failing && verifiedCurrent && verifiedAt !== null
    && (state.openedAtUtc === null || verifiedAt >= Date.parse(state.openedAtUtc)) };
}

async function observation(connection: PoolConnection, current: Context) {
  const verified = await readGoogleCalendarVerified(connection, current.configurationId);
  if (current.configurationFailed) return { verified, sourceHash: null, sourceFailed: true, job: null };
  let sourceHash: string;
  try { sourceHash = (await readCalendarSourceSnapshot(connection)).sourceHash; }
  catch { return { verified, sourceHash: null, sourceFailed: true, job: null }; }
  return { verified, sourceHash, sourceFailed: false,
    job: await readCurrentCalendarHealthJob(connection, current.configurationId, sourceHash) };
}

export async function recordGoogleCalendarVerified(pool: Pool, input: Readonly<{ configurationId: string; sourceHash: string }>, now: Date): Promise<void> {
  if (!isGoogleCalendarPrimaryPool(pool)) throw new Error("Calendar verified context is invalid.");
  await withUtcTransaction(pool, connection => storeGoogleCalendarVerified(connection, { ...input, verifiedAtUtc: now.toISOString() }, now));
}

export async function monitorGoogleCalendarHealth(pool: Pool, now: Date): Promise<Readonly<{ warningQueued: number; recoveryQueued: number }>> {
  if (!isGoogleCalendarPrimaryPool(pool)) throw new Error("Calendar health context is invalid.");
  const current = await context(pool);
  if (!current) return { warningQueued: 0, recoveryQueued: 0 };
  // Device discovery is outside the primary transaction; each account/version
  // is checked again in that transaction and again by the push adapter.
  let devices: readonly Device[] = [];
  try { devices = await listActivePushSubscriptionsForWorkspace(PRIMARY_WORKSPACE_CODE); }
  catch { /* Persist monitoring even when the notification channel is unavailable. */ }
  if (devices.length > 100) throw new Error("Calendar health device limit exceeded.");
  return withUtcTransaction(pool, async connection => {
    const before = await lockGoogleCalendarHealthState(connection, current.configurationId, now);
    const observed = await observation(connection, current);
    const health = evaluateCalendarHealth({ state: before, ...observed, now });
    const [owners] = await connection.execute<RowDataPacket[]>("SELECT id, credential_version FROM user_account WHERE BINARY role = 'owner' AND BINARY status = 'active'");
    const active = new Map(owners.map(owner => [String(owner.id), Number(owner.credential_version)]));
    const eligible = devices.filter(device => device.workspaceCode === PRIMARY_WORKSPACE_CODE && active.get(device.userAccountId) === device.credentialVersion);
    let state: GoogleCalendarHealthState = { ...before, lastCheckedAtUtc: now.toISOString(), activeDevices: eligible.length };
    if (health.failing && before.phase !== "warning") state = { ...state, phase: "warning", incidentId: randomUUID(),
      openedAtUtc: now.toISOString(), lastTransitionAtUtc: now.toISOString() };
    else if (before.phase === "warning" && health.recovered) state = { ...state, phase: "healthy", lastTransitionAtUtc: now.toISOString() };
    let warningQueued = 0; let recoveryQueued = 0;
    if (state.incidentId !== null) {
      const phase = state.phase === "warning" ? "warning" : "recovery";
      const warned = phase === "recovery" ? await readCalendarHealthAcceptedRecipients(connection, current.configurationId, state.incidentId) : null;
      for (const device of eligible) {
        if (warned && !warned.has(`${device.id}:${device.userAccountId}:${device.credentialVersion}`)) continue;
        const result = await enqueuePushDelivery(connection, { availableAtUtc: toUtcDateTime6(now),
          idempotencyKey: `gcal-health:${current.configurationId}:${state.incidentId}:${phase}:${device.id}`,
          payload: { subscriptionId: device.id, recipientAccountId: device.userAccountId, credentialVersion: device.credentialVersion,
            workspaceCode: PRIMARY_WORKSPACE_CODE, calendarHealth: { configurationId: current.configurationId, incidentId: state.incidentId, phase },
            notification: { title: phase === "warning" ? "Takvim bağlantısı uyarısı" : "Takvim bağlantısı düzeldi",
              body: phase === "warning" ? "Google Takvim güncellemeleri aksıyor. Portal Pusula’daki programınız korunuyor."
                : "Programınız Google Takvim ile yeniden eşitlendi.",
              url: "/ayarlar", tag: "gcal-health", expiresAtUtc: toUtcDateTime6(new Date(now.getTime() + ALERT_TTL_MS)) } } });
        if (result.inserted) { if (phase === "warning") warningQueued += 1; else recoveryQueued += 1; }
      }
    }
    await storeGoogleCalendarHealthState(connection, state, now);
    return { warningQueued, recoveryQueued };
  });
}

export async function recordCalendarHealthPushAccepted(pool: Pool, metadata: CalendarHealthPushMetadata,
  recipient: Readonly<{ subscriptionId: string; recipientAccountId: string; credentialVersion: number }>, now: Date): Promise<void> {
  if (metadata.phase !== "warning") return;
  if (!isGoogleCalendarPrimaryPool(pool)) throw new Error("Calendar health acceptance context is invalid.");
  await withUtcTransaction(pool, connection => storeCalendarHealthAccepted(connection, {
    configurationId: metadata.configurationId, incidentId: metadata.incidentId, ...recipient, acceptedAtUtc: now.toISOString(),
  }, now));
}

export async function calendarHealthPushIsCurrent(pool: Pool, metadata: CalendarHealthPushMetadata, now: Date): Promise<boolean> {
  if (!isGoogleCalendarPrimaryPool(pool)) return false;
  const current = await context(pool);
  if (!current || current.configurationId !== metadata.configurationId) return false;
  return withUtcConsistentRead(pool, async connection => {
    const state = await readGoogleCalendarHealthState(connection, current.configurationId);
    if (!state || state.incidentId !== metadata.incidentId) return false;
    const health = evaluateCalendarHealth({ state, ...await observation(connection, current), now });
    return metadata.phase === "warning" ? state.phase === "warning" && !health.recovered
      : state.phase === "healthy" && health.recovered;
  });
}

export async function getCalendarHealthMonitorStatus(pool: Pool, configurationId: string,
  owner?: Readonly<{ userAccountId: string; credentialVersion: number }>): Promise<Readonly<{
  state: "healthy" | "warning" | "starting"; lastCheckedAtUtc: string | null; lastVerifiedAtUtc: string | null;
  eligibleDeviceCount: number; warningQueued: number; recoveryQueued: number;
}>> {
  if (!isGoogleCalendarPrimaryPool(pool)) throw new Error("Calendar health context is invalid.");
  let devices: readonly Device[] = [];
  try { devices = await listActivePushSubscriptionsForWorkspace(PRIMARY_WORKSPACE_CODE); }
  catch { /* An unavailable notification channel has no confirmed eligible device. */ }
  return withUtcConsistentRead(pool, async connection => {
    const state = await readGoogleCalendarHealthState(connection, configurationId);
    const verified = await readGoogleCalendarVerified(connection, configurationId);
    const [owners] = await connection.execute<RowDataPacket[]>("SELECT id, credential_version FROM user_account WHERE BINARY role = 'owner' AND BINARY status = 'active'");
    const active = new Map(owners.map(row => [String(row.id), Number(row.credential_version)]));
    const eligibleDeviceCount = devices.filter(device => device.workspaceCode === PRIMARY_WORKSPACE_CODE
      && active.get(device.userAccountId) === device.credentialVersion
      && (!owner || (device.userAccountId === owner.userAccountId && device.credentialVersion === owner.credentialVersion))).length;
    const counts = state?.incidentId ? await readCalendarHealthDeliveryCounts(connection, configurationId, state.incidentId, owner)
      : { warningQueued: 0, recoveryQueued: 0 };
    return { state: state?.phase === "warning" ? "warning" : verified ? "healthy" : "starting",
      lastCheckedAtUtc: state?.lastCheckedAtUtc ?? null, lastVerifiedAtUtc: verified?.verifiedAtUtc ?? null,
      eligibleDeviceCount, ...counts };
  });
}
