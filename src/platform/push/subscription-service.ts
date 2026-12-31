import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { getPushEnvironment } from "@/platform/config/push-env";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { getRegistryPool } from "@/platform/workspaces/registry";
import { WORKSPACE_CODE_PATTERN } from "@/platform/workspaces/identity";
import { assertCanonicalUuid } from "@/platform/validation/canonical-identifiers";
import { parsePushDeviceCookie } from "./device-cookie";
import { enqueuePushDelivery } from "./outbox-push";
import { enrollPushSubscriptionSchema, utcInstantMilliseconds, type EnrollPushSubscriptionInput } from "./subscription-validation";
import { findPushSubscription, listWorkspacePushSubscriptions, lockOwnerPushSubscriptions, recordPushTestClaim,
  revokePushSubscription, storePushSubscription, subscriptionBelongsTo,
  type PushDeviceOwner, type PushSubscriptionRecord } from "./subscription-repository";

export class PushSettingsError extends Error {
  constructor(readonly code: "push_disabled" | "device_required" | "rate_limited" | "device_limit") {
    super("Push settings request could not be completed."); this.name = "PushSettingsError";
  }
}

export class PushValidationError extends Error {
  constructor() { super("Push settings input is invalid."); this.name = "PushValidationError"; }
}

export type PushSettingsView = Readonly<{
  enabled: boolean; publicKey: string | null;
  device: Readonly<{ id: string; label: string; lastAcceptedAtUtc: string | null; lastErrorCode: string | null }> | null;
}>;

function assertOwner(owner: PushDeviceOwner): void {
  assertCanonicalUuid(owner.userAccountId);
  if (!WORKSPACE_CODE_PATTERN.test(owner.workspaceCode) || !Number.isSafeInteger(owner.credentialVersion) || owner.credentialVersion < 1) {
    throw new Error("Push owner is invalid.");
  }
}

function activeSubscription(record: PushSubscriptionRecord | null, keyId: string, now: Date): record is PushSubscriptionRecord {
  return record !== null && record.status === "active" && record.vapidKeyId === keyId
    && (record.expirationAtUtc === null || utcInstantMilliseconds(record.expirationAtUtc) > now.getTime());
}

function deviceView(record: PushSubscriptionRecord | null): PushSettingsView["device"] {
  return record ? { id: record.id, label: record.label, lastAcceptedAtUtc: record.lastAcceptedAtUtc, lastErrorCode: record.lastErrorCode } : null;
}

export async function getPushSettings(owner: PushDeviceOwner, cookie: string | undefined): Promise<PushSettingsView> {
  const environment = getPushEnvironment();
  if (!environment.enabled) return { enabled: false, publicKey: null, device: null };
  assertOwner(owner);
  const id = parsePushDeviceCookie(cookie);
  const record = id ? await withUtcConsistentRead(getRegistryPool(), (connection) => findPushSubscription(connection, id)) : null;
  return { enabled: true, publicKey: environment.publicKey,
    device: deviceView(activeSubscription(record, environment.keyId, new Date()) && subscriptionBelongsTo(record, owner) ? record : null) };
}

export async function enrollPushDevice(owner: PushDeviceOwner, rawInput: EnrollPushSubscriptionInput,
  previousCookie: string | undefined, now = new Date()): Promise<PushSettingsView & { device: NonNullable<PushSettingsView["device"]> }> {
  const environment = getPushEnvironment();
  if (!environment.enabled) throw new PushSettingsError("push_disabled");
  assertOwner(owner);
  const input = enrollPushSubscriptionSchema.parse(rawInput);
  const expiration = input.subscription.expirationTime;
  if (expiration != null && (expiration <= now.getTime() || expiration > 253_402_300_799_999)) throw new PushValidationError();
  const id = randomUUID();
  const nowUtc = toUtcDateTime6(now);
  const label = input.deviceLabel ?? "Bu cihaz";
  await withUtcTransaction(getRegistryPool(), async (connection) => {
    const devices = await lockOwnerPushSubscriptions(connection, owner);
    const endpointHash = createHash("sha256").update(input.subscription.endpoint).digest("hex");
    const previousDeviceId = parsePushDeviceCookie(previousCookie);
    if (devices.filter((device) => subscriptionBelongsTo(device, owner) && activeSubscription(device, environment.keyId, now)
      && device.id !== previousDeviceId && device.endpointHash !== endpointHash).length >= 10) throw new PushSettingsError("device_limit");
    await storePushSubscription(connection, { id, owner, endpointHash, subscription: input.subscription,
      vapidKeyId: environment.keyId, label, expirationAtUtc: expiration == null ? null : toUtcDateTime6(new Date(expiration)),
      nowUtc, previousDeviceId });
  });
  return { enabled: true, publicKey: environment.publicKey, device: { id, label, lastAcceptedAtUtc: null, lastErrorCode: null } };
}

export async function revokeCurrentPushDevice(owner: PushDeviceOwner, cookie: string | undefined): Promise<void> {
  const id = parsePushDeviceCookie(cookie);
  if (!id) return;
  assertOwner(owner);
  await withUtcTransaction(getRegistryPool(), async (connection) => {
    const record = await findPushSubscription(connection, id);
    if (record && subscriptionBelongsTo(record, owner)) await revokePushSubscription(connection, id, toUtcDateTime6(new Date()));
  });
}

// The HttpOnly random cookie is the capability for the currently enrolled
// browser. Logout can revoke it even after the signed login has expired.
export async function revokePushDeviceForLogout(cookie: string | undefined): Promise<void> {
  const id = parsePushDeviceCookie(cookie);
  if (!id) return;
  // Enrollment issued this capability only after storing its subscription.
  // Revocation remains necessary while sending is disabled or misconfigured;
  // otherwise re-enabling delivery would revive a logged-out device.
  await withUtcTransaction(getRegistryPool(), (connection) => revokePushSubscription(connection, id, toUtcDateTime6(new Date())));
}

export async function reconcilePushDeviceForLogin(cookie: string | undefined, owner: PushDeviceOwner | null): Promise<boolean> {
  const id = parsePushDeviceCookie(cookie);
  if (!id) return false;
  if (owner) assertOwner(owner);
  return withUtcTransaction(getRegistryPool(), async (connection) => {
    const record = await findPushSubscription(connection, id);
    // A normal login after session expiry does not replace this device's
    // notification identity. Account, workspace or credential changes do.
    if (record && record.status === "active" && owner && subscriptionBelongsTo(record, owner)) return true;
    if (record) await revokePushSubscription(connection, id, toUtcDateTime6(new Date()));
    return false;
  });
}

export async function listActivePushSubscriptionsForWorkspace(workspaceCode: string): Promise<PushSubscriptionRecord[]> {
  const environment = getPushEnvironment();
  if (!environment.enabled) return [];
  if (!WORKSPACE_CODE_PATTERN.test(workspaceCode)) throw new Error("Push workspace is invalid.");
  const records = await withUtcConsistentRead(getRegistryPool(), (connection) => listWorkspacePushSubscriptions(connection, workspaceCode));
  const now = new Date();
  return records.filter((record) => activeSubscription(record, environment.keyId, now));
}

export async function queuePushTest(pool: Pool, owner: PushDeviceOwner, cookie: string | undefined, now = new Date()): Promise<void> {
  const environment = getPushEnvironment();
  if (!environment.enabled) throw new PushSettingsError("push_disabled");
  assertOwner(owner);
  const id = parsePushDeviceCookie(cookie);
  if (!id) throw new PushSettingsError("device_required");
  const nowUtc = toUtcDateTime6(now);
  await withUtcTransaction(getRegistryPool(), async (connection) => {
    const devices = await lockOwnerPushSubscriptions(connection, owner);
    const record = devices.find((device) => device.id === id);
    if (!record || !subscriptionBelongsTo(record, owner) || !activeSubscription(record, environment.keyId, now)) throw new PushSettingsError("device_required");
    if (devices.some((device) => device.lastTestAtUtc !== null && now.getTime() - utcInstantMilliseconds(device.lastTestAtUtc) < 60_000)) {
      throw new PushSettingsError("rate_limited");
    }
    await recordPushTestClaim(connection, id, nowUtc);
  });
  await withUtcTransaction(pool, (connection) => enqueuePushDelivery(connection, {
    availableAtUtc: nowUtc, idempotencyKey: `push-test:${id}:${Math.floor(now.getTime() / 60_000)}`,
    payload: { subscriptionId: id, recipientAccountId: owner.userAccountId, workspaceCode: owner.workspaceCode,
      credentialVersion: owner.credentialVersion, notification: { title: "Portal Pusula", body: "Telefon bildirimleri bu cihazda hazır.",
        url: "/ayarlar", tag: `push-test:${id}`, expiresAtUtc: new Date(now.getTime() + 60_000).toISOString() } },
  })).then(() => undefined);
}
