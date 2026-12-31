import "server-only";
import { createHash } from "node:crypto";
import { generateRequestDetails, type PushSubscription, type RequestDetails, type RequestOptions } from "web-push";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { getPushEnvironment } from "@/platform/config/push-env";
import type { PushEnvironment } from "@/platform/config/push-env.schema";
import { registeredMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { calendarHealthPushIsCurrent, recordCalendarHealthPushAccepted } from "@/platform/google-calendar/health-monitor";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import type { OutboxAdapter } from "@/platform/outbox/dispatcher";
import { getRegistryPool, resolveWorkspace } from "@/platform/workspaces/registry";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";
import { PUSH_OUTBOX_EVENT_TYPE, PUSH_OUTBOX_SCHEMA_VERSION, pushOutboxPayloadSchema,
  type CalendarHealthPushMetadata, type PushOutboxPayload } from "./outbox-push";
import { findPushSubscription, recordPushOutcome, subscriptionBelongsTo,
  type PushDeviceOwner, type PushSubscriptionRecord } from "./subscription-repository";
import { isAllowedPushEndpoint, pushSubscriptionSchema, utcInstantMilliseconds } from "./subscription-validation";

export class PushDeliveryError extends Error {
  constructor() { super("Push delivery failed safely."); this.name = "PushDeliveryError"; }
}

export type PushDeliveryOutcome = Readonly<{ errorCode: string | null; accepted?: boolean; retire?: boolean }>;
type Dependencies = Readonly<{
  pool: Pool;
  getEnvironment?: () => PushEnvironment;
  getSubscription?: (id: string) => Promise<PushSubscriptionRecord | null>;
  isWorkspacePool?: (workspaceCode: string) => Promise<boolean>;
  ownerIsActive?: (accountId: string, credentialVersion: number) => Promise<boolean>;
  visitIsCurrent?: (visit: NonNullable<PushOutboxPayload["visit"]>) => Promise<boolean>;
  calendarHealthIsCurrent?: (metadata: CalendarHealthPushMetadata, now: Date) => Promise<boolean>;
  recordCalendarHealthAccepted?: (metadata: CalendarHealthPushMetadata,
    recipient: Pick<PushOutboxPayload, "subscriptionId" | "recipientAccountId" | "credentialVersion">, now: Date) => Promise<void>;
  recordOutcome?: (id: string, owner: PushDeviceOwner, outcome: PushDeliveryOutcome) => Promise<void>;
  fetchPush?: typeof fetch;
  prepareRequest?: (subscription: PushSubscription, payload: string, options: RequestOptions) => RequestDetails;
  now?: () => Date;
  timeoutMs?: number;
}>;

async function activeOwner(pool: Pool, accountId: string, credentialVersion: number): Promise<boolean> {
  return withUtcConsistentRead(pool, async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id FROM user_account
      WHERE id = ? AND credential_version = ? AND BINARY role = 'owner' AND BINARY status = 'active' LIMIT 1`, [accountId, credentialVersion]);
    return rows.length === 1;
  });
}

async function currentVisit(pool: Pool, visit: NonNullable<PushOutboxPayload["visit"]>): Promise<boolean> {
  return withUtcConsistentRead(pool, async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>(`SELECT visit.id
      FROM monthly_visit_commitment visit
      INNER JOIN consulting_contract contract ON contract.id = visit.contract_id
      INNER JOIN customer ON customer.id = contract.customer_id
      LEFT JOIN project ON project.id = contract.project_id
      WHERE visit.id = ? AND BINARY visit.resolution_status IN ('planned', 'makeup_pending')
        AND visit.internal_planned_at_utc = ?
        AND BINARY contract.status = 'active' AND contract.archived_at_utc IS NULL
        AND BINARY customer.status = 'active' AND customer.archived_at_utc IS NULL
        AND (contract.project_id IS NULL OR (project.id IS NOT NULL AND project.archived_at_utc IS NULL
          AND BINARY project.status IN ('planned', 'active')))
      LIMIT 1`, [visit.id, toUtcDateTime6(new Date(utcInstantMilliseconds(visit.startsAtUtc)))]);
    return rows.length === 1;
  });
}

export function createWebPushOutboxAdapter(dependencies: Dependencies): OutboxAdapter {
  const getEnvironment = dependencies.getEnvironment ?? getPushEnvironment;
  const getSubscription = dependencies.getSubscription ?? ((id: string) => withUtcConsistentRead(getRegistryPool(), (connection) => findPushSubscription(connection, id)));
  const isWorkspacePool = dependencies.isWorkspacePool ?? (async (code: string) => {
    const workspace = await resolveWorkspace(code);
    return registeredMySqlPoolDatabase(dependencies.pool) === workspace.database.DB_NAME;
  });
  const ownerIsActive = dependencies.ownerIsActive ?? ((id: string, version: number) => activeOwner(dependencies.pool, id, version));
  const visitIsCurrent = dependencies.visitIsCurrent ?? ((visit) => currentVisit(dependencies.pool, visit));
  const calendarHealthIsCurrent = dependencies.calendarHealthIsCurrent
    ?? ((metadata, at) => calendarHealthPushIsCurrent(dependencies.pool, metadata, at));
  const recordCalendarHealthAccepted = dependencies.recordCalendarHealthAccepted
    ?? ((metadata, recipient, at) => recordCalendarHealthPushAccepted(dependencies.pool, metadata, recipient, at));
  const now = dependencies.now ?? (() => new Date());
  const recordOutcome = dependencies.recordOutcome ?? ((id: string, owner: PushDeviceOwner, outcome: PushDeliveryOutcome) =>
    withUtcTransaction(getRegistryPool(), (connection) => recordPushOutcome(connection, id, owner, { ...outcome, nowUtc: toUtcDateTime6(now()) })));
  const fetchPush = dependencies.fetchPush ?? fetch;
  const prepareRequest = dependencies.prepareRequest ?? generateRequestDetails;
  const timeoutMs = dependencies.timeoutMs ?? 2_000;

  return { async deliver(delivery, parentSignal) {
    try {
      if (delivery.eventType !== PUSH_OUTBOX_EVENT_TYPE || delivery.schemaVersion !== PUSH_OUTBOX_SCHEMA_VERSION) throw new PushDeliveryError();
      const environment = getEnvironment();
      if (!environment.enabled) return;
      const parsed = pushOutboxPayloadSchema.safeParse(delivery.payload);
      if (!parsed.success) throw new PushDeliveryError();
      const payload = parsed.data;
      if (payload.calendarHealth && payload.workspaceCode !== PRIMARY_WORKSPACE_CODE) return;
      const expiry = utcInstantMilliseconds(payload.notification.expiresAtUtc);
      if (expiry <= now().getTime()) return;
      if (payload.visit) {
        const start = utcInstantMilliseconds(payload.visit.startsAtUtc);
        if (expiry > start || start <= now().getTime() || start - payload.visit.leadMinutes * 60_000 > now().getTime()) return;
      }
      if (!await isWorkspacePool(payload.workspaceCode)) return;
      const owner = { workspaceCode: payload.workspaceCode, userAccountId: payload.recipientAccountId, credentialVersion: payload.credentialVersion };
      const subscription = await getSubscription(payload.subscriptionId);
      if (!subscription || subscription.status !== "active" || !subscriptionBelongsTo(subscription, owner)
        || subscription.vapidKeyId !== environment.keyId) return;
      if (subscription.expirationAtUtc !== null && utcInstantMilliseconds(subscription.expirationAtUtc) <= now().getTime()) {
        await recordOutcome(subscription.id, owner, { errorCode: "subscription_expired", retire: true }); return;
      }
      if (!await ownerIsActive(payload.recipientAccountId, payload.credentialVersion)) return;
      if (payload.visit && !await visitIsCurrent(payload.visit)) return;
      if (payload.calendarHealth && !await calendarHealthIsCurrent(payload.calendarHealth, now())) return;
      const browserSubscription = pushSubscriptionSchema.safeParse({ endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth } });
      if (!browserSubscription.success) {
        await recordOutcome(subscription.id, owner, { errorCode: "subscription_invalid", retire: true }); return;
      }
      const remainingSeconds = Math.floor((expiry - now().getTime()) / 1000);
      if (remainingSeconds < 1) return;
      if (parentSignal?.aborted) throw new PushDeliveryError();
      const request = prepareRequest(browserSubscription.data, JSON.stringify({ ...payload.notification,
        expiresAtUtc: new Date(expiry).toISOString() }), {
        vapidDetails: { subject: environment.subject, publicKey: environment.publicKey, privateKey: environment.privateKey },
        TTL: Math.min(remainingSeconds, 3600), urgency: "high", topic: createHash("sha256").update(payload.notification.tag).digest("base64url").slice(0, 32),
      });
      if (!isAllowedPushEndpoint(request.endpoint) || request.endpoint !== subscription.endpoint || request.method !== "POST") throw new PushDeliveryError();
      const controller = new AbortController();
      const abort = () => controller.abort();
      parentSignal?.addEventListener("abort", abort, { once: true });
      if (parentSignal?.aborted) controller.abort();
      const timer = setTimeout(abort, timeoutMs);
      let response: Response;
      try {
        response = await fetchPush(request.endpoint, { method: "POST", headers: request.headers,
          body: new Uint8Array(request.body ?? []), cache: "no-store", credentials: "omit",
          redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal });
      } catch {
        await recordOutcome(subscription.id, owner, { errorCode: "delivery_failed" });
        throw new PushDeliveryError();
      } finally {
        clearTimeout(timer); parentSignal?.removeEventListener("abort", abort);
      }
      // Provider response bodies can contain endpoint credentials. Never read
      // or log them, and stop their streams once headers suffice.
      try { void response.body?.cancel().catch(() => undefined); } catch { /* No effect on outcome. */ }
      if (response.status === 404 || response.status === 410) {
        await recordOutcome(subscription.id, owner, { errorCode: "subscription_expired", retire: true }); return;
      }
      if (!response.ok) {
        // Authentication/configuration errors must not disable valid devices.
        // Only 404/410 prove that this subscription can no longer be used.
        await recordOutcome(subscription.id, owner, { errorCode: response.status === 429 ? "provider_rate_limited" : "delivery_failed" });
        throw new PushDeliveryError();
      }
      await recordOutcome(subscription.id, owner, { errorCode: null, accepted: true });
      if (payload.calendarHealth) await recordCalendarHealthAccepted(payload.calendarHealth,
        { subscriptionId: payload.subscriptionId, recipientAccountId: payload.recipientAccountId, credentialVersion: payload.credentialVersion }, now());
    } catch {
      throw new PushDeliveryError();
    }
  } };
}
