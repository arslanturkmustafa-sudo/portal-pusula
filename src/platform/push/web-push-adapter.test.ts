// @vitest-environment node
import { createECDH } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/platform/google-calendar/health-monitor", () => ({ calendarHealthPushIsCurrent: vi.fn(), recordCalendarHealthPushAccepted: vi.fn() }));
import { parsePushEnvironment } from "@/platform/config/push-env.schema";
import { calendarHealthPushIsCurrent, recordCalendarHealthPushAccepted } from "@/platform/google-calendar/health-monitor";
import type { OutboxDelivery } from "@/platform/outbox/dispatcher";
import { PUSH_OUTBOX_EVENT_TYPE, PUSH_OUTBOX_SCHEMA_VERSION, type PushOutboxPayload } from "./outbox-push";
import { createWebPushOutboxAdapter, PushDeliveryError } from "./web-push-adapter";
import type { PushSubscriptionRecord } from "./subscription-repository";

const accountId = "10000000-0000-4000-8000-000000000001";
const subscriptionId = "20000000-0000-4000-8000-000000000002";
const visitId = "30000000-0000-4000-8000-000000000003";
const calendarHealth = { configurationId: "c".repeat(64), incidentId: "40000000-0000-4000-8000-000000000004", phase: "warning" as const };
const clock = new Date("2026-11-14T07:00:00Z");
const curve = createECDH("prime256v1"); curve.setPrivateKey(Buffer.alloc(32, 7));
const environment = parsePushEnvironment({ PUSH_NOTIFICATIONS_ENABLED: "true", VAPID_PUBLIC_KEY: curve.getPublicKey().toString("base64url"),
  VAPID_PRIVATE_KEY: curve.getPrivateKey().toString("base64url"), VAPID_SUBJECT: "mailto:notifications@example.test" });
if (!environment.enabled) throw new Error("Test configuration is disabled.");
const device: PushSubscriptionRecord = { id: subscriptionId, userAccountId: accountId, workspaceCode: "default", credentialVersion: 1,
  endpointHash: "a".repeat(64), endpoint: "https://fcm.googleapis.com/wp/test-subscription", p256dh: curve.getPublicKey().toString("base64url"),
  auth: Buffer.alloc(16, 2).toString("base64url"), vapidKeyId: environment.keyId, label: "Telefon", status: "active",
  expirationAtUtc: null, lastAcceptedAtUtc: null, lastErrorCode: null, lastTestAtUtc: null,
  createdAtUtc: "2026-11-13 07:00:00.000000", updatedAtUtc: "2026-11-13 07:00:00.000000" };

function payload(): PushOutboxPayload {
  return { subscriptionId, recipientAccountId: accountId, workspaceCode: "default", credentialVersion: 1,
    notification: { title: "Portal Pusula", body: "Planlı ziyaretiniz yaklaşıyor.", url: "/gunum", tag: "visit:test:30",
      expiresAtUtc: "2026-11-14T07:30:00Z" }, visit: { id: visitId, startsAtUtc: "2026-11-14 07:30:00.000000", leadMinutes: 30 } };
}
function delivery(value = payload()): OutboxDelivery {
  return { eventType: PUSH_OUTBOX_EVENT_TYPE, schemaVersion: PUSH_OUTBOX_SCHEMA_VERSION, idempotencyKey: "test:push", payload: value };
}
function healthPayload(phase: "warning" | "recovery" = "warning"): PushOutboxPayload {
  const value = payload();
  delete value.visit;
  return { ...value, calendarHealth: { ...calendarHealth, phase } };
}
function setup(overrides: Partial<Parameters<typeof createWebPushOutboxAdapter>[0]> = {}) {
  const fetchPush = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));
  const recordOutcome = vi.fn(async () => undefined);
  const getSubscription = vi.fn(async () => device);
  const ownerIsActive = vi.fn(async () => true);
  const visitIsCurrent = vi.fn(async () => true);
  const calendarHealthIsCurrent = vi.fn(async () => true);
  const recordCalendarHealthAccepted = vi.fn(async () => undefined);
  const pool = {} as Pool;
  const adapter = createWebPushOutboxAdapter({ pool, getEnvironment: () => environment,
    now: () => clock, isWorkspacePool: async () => true, fetchPush, recordOutcome,
    getSubscription, ownerIsActive, visitIsCurrent, calendarHealthIsCurrent, recordCalendarHealthAccepted, ...overrides });
  return { adapter, pool, fetchPush, recordOutcome, getSubscription, ownerIsActive, visitIsCurrent,
    calendarHealthIsCurrent, recordCalendarHealthAccepted };
}
afterEach(() => vi.useRealTimers());

describe("Web Push durable delivery", () => {
  it("does not query subscriptions or send when disabled", async () => {
    const test = setup({ getEnvironment: () => ({ enabled: false }) });
    await test.adapter.deliver(delivery());
    expect(test.getSubscription).not.toHaveBeenCalled(); expect(test.fetchPush).not.toHaveBeenCalled();
  });
  it.each([
    { workspaceCode: "another" }, { userAccountId: "40000000-0000-4000-8000-000000000004" }, { credentialVersion: 2 },
    { status: "revoked" as const }, { vapidKeyId: "b".repeat(16) },
  ])("suppresses stale device bindings and changed keys", async (change) => {
    const test = setup({ getSubscription: async () => ({ ...device, ...change }) });
    await test.adapter.deliver(delivery()); expect(test.fetchPush).not.toHaveBeenCalled();
  });
  it("suppresses dispatch to the wrong workspace DB or a revoked owner", async () => {
    const wrongWorkspace = setup({ isWorkspacePool: async () => false });
    await wrongWorkspace.adapter.deliver(delivery()); expect(wrongWorkspace.getSubscription).not.toHaveBeenCalled();
    const disabledOwner = setup({ ownerIsActive: async () => false });
    await disabledOwner.adapter.deliver(delivery()); expect(disabledOwner.fetchPush).not.toHaveBeenCalled();
  });
  it("drops expired, cancelled and rescheduled reminders", async () => {
    const test = setup({ visitIsCurrent: async () => false });
    await test.adapter.deliver(delivery()); expect(test.fetchPush).not.toHaveBeenCalled();
    const expired = payload(); expired.notification.expiresAtUtc = clock.toISOString();
    const other = setup(); await other.adapter.deliver(delivery(expired)); expect(other.getSubscription).not.toHaveBeenCalled();
  });
  it("encrypts notification contents and records only provider acceptance", async () => {
    const test = setup();
    await test.adapter.deliver(delivery());
    expect(test.fetchPush).toHaveBeenCalledTimes(1);
    const [endpoint, request] = test.fetchPush.mock.calls[0];
    expect(endpoint).toBe(device.endpoint);
    expect(request).toMatchObject({ method: "POST", redirect: "error", credentials: "omit", cache: "no-store" });
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(Buffer.from(request?.body as Uint8Array).toString("utf8")).not.toContain("Planlı ziyaretiniz");
    expect(request?.headers).toMatchObject({ "Content-Encoding": "aes128gcm", TTL: 1800 });
    expect(test.recordOutcome).toHaveBeenCalledWith(subscriptionId, { workspaceCode: "default", userAccountId: accountId, credentialVersion: 1 }, { errorCode: null, accepted: true });
    expect(test.calendarHealthIsCurrent).not.toHaveBeenCalled();
    expect(test.recordCalendarHealthAccepted).not.toHaveBeenCalled();
  });
  it.each([
    { phase: "warning", reason: "the calendar recovered" },
    { phase: "warning", reason: "a later incident replaced the warning" },
    { phase: "recovery", reason: "the calendar became unhealthy again" },
  ] as const)("drops a queued $phase when $reason", async ({ phase }) => {
    const freshness = vi.fn(async () => false);
    const prepareRequest = vi.fn();
    const test = setup({ calendarHealthIsCurrent: freshness, prepareRequest });
    await expect(test.adapter.deliver(delivery(healthPayload(phase)))).resolves.toBeUndefined();
    expect(test.ownerIsActive).toHaveBeenCalledWith(accountId, 1);
    expect(freshness).toHaveBeenCalledWith({ ...calendarHealth, phase }, clock);
    expect(prepareRequest).not.toHaveBeenCalled(); expect(test.fetchPush).not.toHaveBeenCalled();
    expect(test.recordOutcome).not.toHaveBeenCalled();
    expect(test.recordCalendarHealthAccepted).not.toHaveBeenCalled();
  });
  it("uses the primary calendar monitor by default after validating the owner", async () => {
    vi.mocked(calendarHealthPushIsCurrent).mockResolvedValueOnce(true);
    vi.mocked(recordCalendarHealthPushAccepted).mockResolvedValueOnce(undefined);
    const test = setup({ calendarHealthIsCurrent: undefined, recordCalendarHealthAccepted: undefined });
    await test.adapter.deliver(delivery(healthPayload()));
    expect(calendarHealthPushIsCurrent).toHaveBeenCalledWith(test.pool, calendarHealth, clock);
    expect(recordCalendarHealthPushAccepted).toHaveBeenCalledWith(test.pool, calendarHealth,
      { subscriptionId, recipientAccountId: accountId, credentialVersion: 1 }, clock);
    expect(test.fetchPush).toHaveBeenCalledTimes(1);
  });
  it("does not record health acceptance for expired notifications or a rejected provider request", async () => {
    const expired = healthPayload(); expired.notification.expiresAtUtc = clock.toISOString();
    const stale = setup();
    await stale.adapter.deliver(delivery(expired));
    expect(stale.fetchPush).not.toHaveBeenCalled(); expect(stale.recordCalendarHealthAccepted).not.toHaveBeenCalled();
    const rejected = setup({ fetchPush: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })) });
    await expect(rejected.adapter.deliver(delivery(healthPayload()))).rejects.toBeInstanceOf(PushDeliveryError);
    expect(rejected.recordCalendarHealthAccepted).not.toHaveBeenCalled();
  });
  it("keeps acceptance receipt failures retryable after provider acceptance without leaking their details", async () => {
    const test = setup({ recordCalendarHealthAccepted: async () => { throw new Error("private-receipt-error"); } });
    await expect(test.adapter.deliver(delivery(healthPayload()))).rejects.toThrow("Push delivery failed safely.");
    expect(test.fetchPush).toHaveBeenCalledTimes(1);
    expect(test.recordOutcome).toHaveBeenCalledWith(subscriptionId, expect.anything(), { errorCode: null, accepted: true });
  });
  it("drops calendar health notifications outside the primary workspace before accessing any binding", async () => {
    const isWorkspacePool = vi.fn(async () => true);
    const test = setup({ isWorkspacePool });
    await test.adapter.deliver(delivery({ ...healthPayload(), workspaceCode: "another" }));
    expect(isWorkspacePool).not.toHaveBeenCalled(); expect(test.getSubscription).not.toHaveBeenCalled();
    expect(test.calendarHealthIsCurrent).not.toHaveBeenCalled(); expect(test.fetchPush).not.toHaveBeenCalled();
  });
  it("retains binding and active-owner guards before reading calendar health", async () => {
    const wrongKey = setup({ getSubscription: async () => ({ ...device, vapidKeyId: "stale-key" }) });
    await wrongKey.adapter.deliver(delivery(healthPayload()));
    expect(wrongKey.calendarHealthIsCurrent).not.toHaveBeenCalled(); expect(wrongKey.fetchPush).not.toHaveBeenCalled();
    const revokedOwner = setup({ ownerIsActive: async () => false });
    await revokedOwner.adapter.deliver(delivery(healthPayload()));
    expect(revokedOwner.calendarHealthIsCurrent).not.toHaveBeenCalled(); expect(revokedOwner.fetchPush).not.toHaveBeenCalled();
  });
  it("keeps health metadata out of the encrypted browser notification body", async () => {
    const prepareRequest = vi.fn<NonNullable<Parameters<typeof createWebPushOutboxAdapter>[0]["prepareRequest"]>>()
      .mockReturnValue({ endpoint: device.endpoint, method: "POST", headers: {}, body: Buffer.from("synthetic encrypted body") });
    const test = setup({ prepareRequest });
    const value = healthPayload();
    await test.adapter.deliver(delivery(value));
    const browserBody = prepareRequest.mock.calls[0][1];
    expect(JSON.parse(browserBody)).toEqual({ ...value.notification, expiresAtUtc: "2026-11-14T07:30:00.000Z" });
    for (const secret of [calendarHealth.configurationId, calendarHealth.incidentId, subscriptionId, accountId]) {
      expect(browserBody).not.toContain(secret);
    }
    expect(browserBody).not.toContain("calendarHealth");
    expect(test.visitIsCurrent).not.toHaveBeenCalled();
    expect(test.fetchPush).toHaveBeenCalledTimes(1);
    expect(test.recordCalendarHealthAccepted).toHaveBeenCalledWith(calendarHealth,
      { subscriptionId, recipientAccountId: accountId, credentialVersion: 1 }, clock);
    expect(test.recordOutcome.mock.invocationCallOrder[0]).toBeLessThan(test.recordCalendarHealthAccepted.mock.invocationCallOrder[0]);
  });
  it("retries a failed calendar freshness check safely without preparing or sending a push", async () => {
    const prepareRequest = vi.fn();
    const test = setup({ calendarHealthIsCurrent: async () => { throw new Error("private-health-database-error"); }, prepareRequest });
    await expect(test.adapter.deliver(delivery(healthPayload()))).rejects.toThrow("Push delivery failed safely.");
    expect(prepareRequest).not.toHaveBeenCalled(); expect(test.fetchPush).not.toHaveBeenCalled();
    expect(test.recordOutcome).not.toHaveBeenCalled();
  });
  it("rejects conflicting visit and calendar metadata before any lookup", async () => {
    const test = setup();
    await expect(test.adapter.deliver(delivery({ ...payload(), calendarHealth }))).rejects.toBeInstanceOf(PushDeliveryError);
    expect(test.getSubscription).not.toHaveBeenCalled(); expect(test.fetchPush).not.toHaveBeenCalled();
  });
  it.each([404, 410])("retires an expired endpoint on HTTP %s without retry", async (status) => {
    const test = setup({ fetchPush: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status })) });
    await expect(test.adapter.deliver(delivery())).resolves.toBeUndefined();
    expect(test.recordOutcome).toHaveBeenCalledWith(subscriptionId, expect.anything(), { errorCode: "subscription_expired", retire: true });
  });
  it.each([401, 429, 503])("retries provider HTTP %s without disabling a valid device", async (status) => {
    const test = setup({ fetchPush: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status })) });
    await expect(test.adapter.deliver(delivery())).rejects.toBeInstanceOf(PushDeliveryError);
    expect(test.recordOutcome).toHaveBeenCalledWith(subscriptionId, expect.anything(), { errorCode: status === 429 ? "provider_rate_limited" : "delivery_failed" });
  });
  it("never requests an arbitrary stored endpoint and never leaks provider errors", async () => {
    const invalid = setup({ getSubscription: async () => ({ ...device, endpoint: "https://127.0.0.1/secrets" }) });
    await invalid.adapter.deliver(delivery()); expect(invalid.fetchPush).not.toHaveBeenCalled();
    const failed = setup({ fetchPush: vi.fn<typeof fetch>().mockRejectedValue(new Error("sensitive-endpoint-token")) });
    await expect(failed.adapter.deliver(delivery())).rejects.toThrow("Push delivery failed safely.");
  });
  it("aborts a slow provider at the absolute deadline", async () => {
    vi.useFakeTimers();
    const fetchPush = vi.fn<typeof fetch>().mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("private-network-detail")), { once: true });
    }));
    const test = setup({ fetchPush });
    const result = test.adapter.deliver(delivery());
    const assertion = expect(result).rejects.toThrow("Push delivery failed safely.");
    await vi.advanceTimersByTimeAsync(2001);
    await assertion;
    expect(fetchPush.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
  it("keeps a valid reminder retryable when its parent dispatch aborts during validation", async () => {
    const controller = new AbortController();
    const test = setup({ visitIsCurrent: async () => { controller.abort(); return true; } });
    await expect(test.adapter.deliver(delivery(), controller.signal)).rejects.toBeInstanceOf(PushDeliveryError);
    expect(test.fetchPush).not.toHaveBeenCalled(); expect(test.recordOutcome).not.toHaveBeenCalled();
  });
});
