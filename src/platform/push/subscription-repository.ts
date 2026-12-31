import "server-only";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { BrowserPushSubscription } from "./subscription-validation";

export type PushDeviceOwner = Readonly<{ workspaceCode: string; userAccountId: string; credentialVersion: number }>;
export type PushSubscriptionRecord = PushDeviceOwner & Readonly<{
  id: string; endpointHash: string; endpoint: string; p256dh: string; auth: string;
  vapidKeyId: string; label: string; status: "active" | "revoked" | "expired";
  expirationAtUtc: string | null; lastAcceptedAtUtc: string | null; lastErrorCode: string | null;
  lastTestAtUtc: string | null; createdAtUtc: string; updatedAtUtc: string;
}>;

function timestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString().replace("T", " ").replace("Z", "000") : String(value);
}

function mapSubscription(row: RowDataPacket): PushSubscriptionRecord {
  if (!["active", "revoked", "expired"].includes(String(row.status)) || !Number.isSafeInteger(Number(row.credential_version))) {
    throw new Error("Push subscription is invalid.");
  }
  return {
    id: String(row.id), endpointHash: String(row.endpoint_hash), workspaceCode: String(row.workspace_code),
    userAccountId: String(row.user_account_id), credentialVersion: Number(row.credential_version),
    endpoint: String(row.endpoint), p256dh: String(row.p256dh), auth: String(row.auth), vapidKeyId: String(row.vapid_key_id),
    label: String(row.label), status: row.status, expirationAtUtc: timestamp(row.expiration_at_utc),
    lastAcceptedAtUtc: timestamp(row.last_accepted_at_utc), lastErrorCode: row.last_error_code === null ? null : String(row.last_error_code),
    lastTestAtUtc: timestamp(row.last_test_at_utc), createdAtUtc: timestamp(row.created_at_utc)!, updatedAtUtc: timestamp(row.updated_at_utc)!,
  };
}

const COLUMNS = `id, endpoint_hash, workspace_code, user_account_id, credential_version,
  endpoint, p256dh, auth, vapid_key_id, label, status, expiration_at_utc,
  last_accepted_at_utc, last_error_code, last_test_at_utc, created_at_utc, updated_at_utc`;

export function subscriptionBelongsTo(record: PushDeviceOwner, owner: PushDeviceOwner): boolean {
  return record.workspaceCode === owner.workspaceCode && record.userAccountId === owner.userAccountId
    && record.credentialVersion === owner.credentialVersion;
}

export async function findPushSubscription(connection: PoolConnection, id: string): Promise<PushSubscriptionRecord | null> {
  const [rows] = await connection.execute<RowDataPacket[]>(`SELECT ${COLUMNS} FROM web_push_subscription WHERE id = ? LIMIT 1`, [id]);
  return rows.length === 1 ? mapSubscription(rows[0]) : null;
}

export async function listWorkspacePushSubscriptions(connection: PoolConnection, workspaceCode: string): Promise<PushSubscriptionRecord[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT ${COLUMNS} FROM web_push_subscription WHERE workspace_code = ? AND BINARY status = 'active' ORDER BY id LIMIT 100`, [workspaceCode]);
  return rows.map(mapSubscription);
}

export async function lockOwnerPushSubscriptions(connection: PoolConnection, owner: PushDeviceOwner): Promise<PushSubscriptionRecord[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT ${COLUMNS} FROM web_push_subscription WHERE workspace_code = ? AND user_account_id = ? ORDER BY id FOR UPDATE`,
    [owner.workspaceCode, owner.userAccountId]);
  return rows.map(mapSubscription);
}

export async function storePushSubscription(connection: PoolConnection, input: Readonly<{
  id: string; owner: PushDeviceOwner; endpointHash: string; subscription: BrowserPushSubscription;
  vapidKeyId: string; label: string; expirationAtUtc: string | null; nowUtc: string; previousDeviceId: string | null;
}>): Promise<void> {
  // Rotating the primary ID on every explicit enrollment fences old queued
  // messages even if the endpoint later switches back to the previous account.
  await connection.execute(`INSERT INTO web_push_subscription
    (id, endpoint_hash, workspace_code, user_account_id, credential_version, endpoint,
     p256dh, auth, vapid_key_id, label, status, expiration_at_utc, created_at_utc, updated_at_utc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    ON DUPLICATE KEY UPDATE id = VALUES(id), workspace_code = VALUES(workspace_code),
      user_account_id = VALUES(user_account_id), credential_version = VALUES(credential_version),
      endpoint = VALUES(endpoint), p256dh = VALUES(p256dh), auth = VALUES(auth),
      vapid_key_id = VALUES(vapid_key_id), label = VALUES(label), status = 'active',
      expiration_at_utc = VALUES(expiration_at_utc), last_accepted_at_utc = NULL,
      last_error_code = NULL, created_at_utc = VALUES(created_at_utc), updated_at_utc = VALUES(updated_at_utc)`,
    [input.id, input.endpointHash, input.owner.workspaceCode, input.owner.userAccountId, input.owner.credentialVersion,
      input.subscription.endpoint, input.subscription.keys.p256dh, input.subscription.keys.auth, input.vapidKeyId,
      input.label, input.expirationAtUtc, input.nowUtc, input.nowUtc]);
  if (input.previousDeviceId) await revokePushSubscription(connection, input.previousDeviceId, input.nowUtc);
}

export async function revokePushSubscription(connection: PoolConnection, id: string, nowUtc: string): Promise<void> {
  await connection.execute("UPDATE web_push_subscription SET status = 'revoked', updated_at_utc = ? WHERE id = ? AND BINARY status = 'active'", [nowUtc, id]);
}

export async function recordPushOutcome(connection: PoolConnection, id: string, owner: PushDeviceOwner,
  input: Readonly<{ nowUtc: string; errorCode: string | null; retire?: boolean; accepted?: boolean }>): Promise<void> {
  await connection.execute(`UPDATE web_push_subscription SET last_error_code = ?,
    status = CASE WHEN ? = 1 THEN 'expired' ELSE status END,
    last_accepted_at_utc = CASE WHEN ? = 1 THEN ? ELSE last_accepted_at_utc END, updated_at_utc = ?
    WHERE id = ? AND workspace_code = ? AND user_account_id = ? AND credential_version = ? AND BINARY status = 'active'`,
    [input.errorCode, input.retire ? 1 : 0, input.accepted ? 1 : 0, input.nowUtc, input.nowUtc,
      id, owner.workspaceCode, owner.userAccountId, owner.credentialVersion]);
}

export async function recordPushTestClaim(connection: PoolConnection, id: string, nowUtc: string): Promise<void> {
  await connection.execute("UPDATE web_push_subscription SET last_test_at_utc = ?, updated_at_utc = ? WHERE id = ? AND BINARY status = 'active'", [nowUtc, nowUtc, id]);
}
