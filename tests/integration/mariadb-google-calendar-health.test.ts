import { createECDH, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixtures = vi.hoisted(() => ({ enabled: true, devices: [] as Array<{
  id: string; workspaceCode: string; userAccountId: string; credentialVersion: number;
}> }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: () => fixtures.enabled
  ? { enabled: true, configurationId: "a".repeat(64), calendarId: "synthetic@group.calendar.google.com",
    serviceAccountEmail: "synthetic@fixture.iam.gserviceaccount.com", privateKey: "synthetic-fixture-not-a-key" }
  : { enabled: false } }));
vi.mock("@/platform/push/subscription-service", () => ({ listActivePushSubscriptionsForWorkspace: async () => fixtures.devices }));
// @ts-expect-error The migration integrity contract is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { hashPassword } from "@/platform/auth/password";
import { parsePushEnvironment } from "@/platform/config/push-env.schema";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { enqueueOutboxEventUsingPool } from "@/platform/outbox/repository";
import { calendarHealthPushIsCurrent, getCalendarHealthMonitorStatus, monitorGoogleCalendarHealth,
  recordGoogleCalendarVerified } from "@/platform/google-calendar/health-monitor";
import { GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE, GOOGLE_CALENDAR_HEALTH_EVENT_TYPE,
  GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE } from "@/platform/google-calendar/health-repository";
import { getCalendarSourceSnapshot } from "@/platform/google-calendar/sync-repository";
import { createWebPushOutboxAdapter } from "@/platform/push/web-push-adapter";
import { PUSH_OUTBOX_EVENT_TYPE, type PushOutboxPayload } from "@/platform/push/outbox-push";
import type { PushSubscriptionRecord } from "@/platform/push/subscription-repository";

const configurationId = "a".repeat(64);
const ids = { owner: "10000000-0000-4000-8000-000000000001", other: "10000000-0000-4000-8000-000000000002",
  member: "10000000-0000-4000-8000-000000000003", customer: "20000000-0000-4000-8000-000000000001",
  contract: "30000000-0000-4000-8000-000000000001", visit: "40000000-0000-4000-8000-000000000001" };
const devices = [ids.owner, ids.other, ids.member].map((userAccountId, index) => ({
  id: `50000000-0000-4000-8000-00000000000${index + 1}`, userAccountId, workspaceCode: "default", credentialVersion: 1,
}));
const now = new Date(Math.ceil((Date.now() + 5 * 60_000) / 3_600_000) * 3_600_000);
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const curve = createECDH("prime256v1"); curve.setPrivateKey(Buffer.alloc(32, 9));
const parsedPushEnvironment = parsePushEnvironment({ PUSH_NOTIFICATIONS_ENABLED: "true",
  VAPID_PUBLIC_KEY: curve.getPublicKey().toString("base64url"), VAPID_PRIVATE_KEY: curve.getPrivateKey().toString("base64url"),
  VAPID_SUBJECT: "mailto:synthetic@example.invalid" });
if (!parsedPushEnvironment.enabled) throw new Error("Synthetic push configuration must be enabled.");
const pushEnvironment = parsedPushEnvironment;

describe.skipIf(process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB !== "1").sequential("Google Calendar health on disposable MariaDB", () => {
  let pool: Pool;
  async function rows(eventType: string) {
    const [result] = await pool.execute<RowDataPacket[]>("SELECT id, status, attempt_count, payload FROM outbox_event WHERE event_type = ? ORDER BY id", [eventType]);
    return result.map(row => ({ id: String(row.id), status: String(row.status), attemptCount: Number(row.attempt_count),
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload }));
  }
  async function pushes(): Promise<PushOutboxPayload[]> { return (await rows(PUSH_OUTBOX_EVENT_TYPE)).map(row => row.payload as PushOutboxPayload); }
  async function seedJob(status: "dead_letter" | "pending", createdAt = now, updatedAt = createdAt) {
    const source = await getCalendarSourceSnapshot(pool);
    const result = await enqueueOutboxEventUsingPool(pool, { eventType: "google_calendar.sync", schemaVersion: 1,
      availableAtUtc: toUtcDateTime6(createdAt), idempotencyKey: `health-fixture:${randomUUID()}`, maxAttempts: 5,
      payload: { workspaceCode: "default", configurationId, sourceHash: source.sourceHash, sourceCount: source.visits.length,
        hourBucket: Math.floor(createdAt.getTime() / 3_600_000) } });
    await pool.execute("UPDATE outbox_event SET status = ?, attempt_count = ?, created_at_utc = ?, updated_at_utc = ? WHERE id = ?",
      [status, status === "dead_letter" ? 5 : 0, toUtcDateTime6(createdAt), toUtcDateTime6(updatedAt), result.id]);
    return source;
  }
  async function acceptWarning(payload: PushOutboxPayload, at: Date) {
    const subscription: PushSubscriptionRecord = { id: payload.subscriptionId, userAccountId: payload.recipientAccountId,
      workspaceCode: "default", credentialVersion: 1, endpointHash: "b".repeat(64),
      endpoint: "https://fcm.googleapis.com/wp/synthetic-health", p256dh: curve.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, 7).toString("base64url"), vapidKeyId: pushEnvironment.keyId, label: "Synthetic phone", status: "active",
      expirationAtUtc: null, lastAcceptedAtUtc: null, lastErrorCode: null, lastTestAtUtc: null,
      createdAtUtc: toUtcDateTime6(now), updatedAtUtc: toUtcDateTime6(now) };
    const fetchPush = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));
    const adapter = createWebPushOutboxAdapter({ pool, getEnvironment: () => pushEnvironment, now: () => at,
      isWorkspacePool: async () => true, getSubscription: async () => subscription, recordOutcome: async () => undefined,
      fetchPush, prepareRequest: input => ({ endpoint: input.endpoint, method: "POST", headers: {}, body: Buffer.from("synthetic") }) });
    await adapter.deliver({ eventType: PUSH_OUTBOX_EVENT_TYPE, schemaVersion: 1, idempotencyKey: "health-accept-fixture", payload });
    return fetchPush;
  }

  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" || DB_USER !== "portal_pusula_test"
      || DB_PASSWORD !== "portal-pusula-local-test-only" || !Number.isInteger(Number(DB_PORT)) || Number(DB_PORT) < 1024 || Number(DB_PORT) === 3306) {
      throw new Error("An isolated disposable loopback database is required.");
    }
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD,
      timezone: "Z", charset: "utf8mb4", dateStrings: true, connectionLimit: 4 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const [existing] = await connection.query<RowDataPacket[]>("SHOW TABLES");
      if (existing.length) throw new Error("Calendar health integration requires an empty disposable database.");
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map(part => part.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      const fixturePasswordHash = await hashPassword("disposable-calendar-health-fixture-only");
      for (const [id, role] of [[ids.owner, "owner"], [ids.other, "owner"], [ids.member, "member"]]) {
        await connection.execute(`INSERT INTO user_account (id, email, display_name, password_hash, role, password_changed_at_utc)
          VALUES (?, ?, 'Synthetic account', ?, ?, UTC_TIMESTAMP(6))`, [id, `${id}@example.invalid`, fixturePasswordHash, role]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic health customer', 'HLTH')", [ids.customer]);
      await connection.execute(`INSERT INTO consulting_contract
        (id, customer_id, status, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day)
        VALUES (?, ?, 'active', '2026-01-01', '2026-12-31', '100.0000', 'exempt', '0.00', 1)`, [ids.contract, ids.customer]);
      await connection.execute(`INSERT INTO monthly_visit_commitment
        (id, contract_id, committed_on, internal_planned_at_utc, internal_duration_minutes)
        VALUES (?, ?, '2026-11-30', '2026-11-30 07:30:00.000000', 60)`, [ids.visit, ids.contract]);
    } finally { connection.release(); }
  }, 30_000);
  beforeEach(async () => {
    fixtures.enabled = true; fixtures.devices = devices;
    await pool.execute("DELETE FROM outbox_event");
    await pool.execute("UPDATE customer SET display_name = 'Synthetic health customer', version = 1 WHERE id = ?", [ids.customer]);
  });
  afterAll(async () => { if (pool) await pool.end(); });

  it("bootstraps without devices in one terminal state row, keeping the schema unchanged", async () => {
    fixtures.devices = [];
    expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    expect(await monitorGoogleCalendarHealth(pool, later(119))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    expect((await rows(GOOGLE_CALENDAR_HEALTH_EVENT_TYPE))[0]).toMatchObject({ status: "delivered", attemptCount: 0,
      payload: { phase: "healthy", incidentId: null, firstSeenAtUtc: now.toISOString() } });
    await monitorGoogleCalendarHealth(pool, later(120));
    const state = await rows(GOOGLE_CALENDAR_HEALTH_EVENT_TYPE);
    expect(state).toHaveLength(1); expect(state[0].payload.phase).toBe("warning");
    expect(await pushes()).toHaveLength(0); expect(await rows(GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE)).toHaveLength(0);
    const [tables] = await pool.query<RowDataPacket[]>("SHOW TABLES");
    expect(tables).toHaveLength(52);
    expect(await getCalendarHealthMonitorStatus(pool, configurationId)).toMatchObject({ state: "warning", eligibleDeviceCount: 0 });
  });
  it("serializes first creation and atomically queues one warning per active owner device", async () => {
    await seedJob("dead_letter");
    const results = await Promise.all([monitorGoogleCalendarHealth(pool, now), monitorGoogleCalendarHealth(pool, now), monitorGoogleCalendarHealth(pool, now)]);
    expect(results.reduce((sum, item) => sum + item.warningQueued, 0)).toBe(2);
    expect(await rows(GOOGLE_CALENDAR_HEALTH_EVENT_TYPE)).toHaveLength(1);
    const notifications = await pushes();
    expect(notifications).toHaveLength(2);
    expect(notifications.map(item => item.recipientAccountId).sort()).toEqual([ids.owner, ids.other].sort());
    expect(await monitorGoogleCalendarHealth(pool, later(1))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    expect(await getCalendarHealthMonitorStatus(pool, configurationId, { userAccountId: ids.owner, credentialVersion: 1 }))
      .toMatchObject({ eligibleDeviceCount: 1, warningQueued: 1, recoveryQueued: 0 });
  });
  it("rolls back state creation and every queued warning when a push enqueue fails", async () => {
    await seedJob("dead_letter");
    await pool.query(`CREATE TRIGGER reject_health_push BEFORE INSERT ON outbox_event FOR EACH ROW
      BEGIN IF NEW.event_type = 'push.send.v1' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic enqueue rejection'; END IF; END`);
    try { await expect(monitorGoogleCalendarHealth(pool, now)).rejects.toThrow(); }
    finally { await pool.query("DROP TRIGGER reject_health_push"); }
    expect(await rows(GOOGLE_CALENDAR_HEALTH_EVENT_TYPE)).toHaveLength(0);
    expect(await pushes()).toHaveLength(0);
    expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 2, recoveryQueued: 0 });
  });
  it("persists and sends an incident even when the authoritative source cannot be read safely", async () => {
    await pool.query("RENAME TABLE monthly_visit_commitment TO synthetic_unavailable_calendar_source");
    try {
      expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 2, recoveryQueued: 0 });
      const warning = (await pushes())[0];
      expect(await calendarHealthPushIsCurrent(pool, warning.calendarHealth!, now)).toBe(true);
      expect(await rows(GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE)).toHaveLength(0);
    } finally { await pool.query("RENAME TABLE synthetic_unavailable_calendar_source TO monthly_visit_commitment"); }
  });
  it("uses the original job creation time at the ten-minute boundary despite retry updates", async () => {
    await seedJob("pending", new Date(now.getTime() - 600_000 + 1), now);
    expect(await monitorGoogleCalendarHealth(pool, now)).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    const boundary = new Date(now.getTime() + 1);
    expect(await monitorGoogleCalendarHealth(pool, boundary)).toEqual({ warningQueued: 2, recoveryQueued: 0 });
  });
  it("requires provider acceptance and a verified current source for recovery, suppressing older incident messages", async () => {
    const source = await seedJob("dead_letter");
    await monitorGoogleCalendarHealth(pool, now);
    const warning = (await pushes()).find(item => item.recipientAccountId === ids.owner)!;
    await pool.execute("UPDATE outbox_event SET status = 'delivered', delivered_at_utc = ? WHERE event_type = ?", [toUtcDateTime6(now), PUSH_OUTBOX_EVENT_TYPE]);
    expect(await monitorGoogleCalendarHealth(pool, later(1))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    expect(await rows(GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE)).toHaveLength(0);
    expect(await acceptWarning(warning, later(1))).toHaveBeenCalledTimes(1);
    expect(await acceptWarning(warning, later(1))).toHaveBeenCalledTimes(1);
    expect(await rows(GOOGLE_CALENDAR_HEALTH_ACCEPTED_EVENT_TYPE)).toHaveLength(1);
    await recordGoogleCalendarVerified(pool, { configurationId, sourceHash: "b".repeat(64) }, later(2));
    expect(await monitorGoogleCalendarHealth(pool, later(2))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    await recordGoogleCalendarVerified(pool, { configurationId, sourceHash: source.sourceHash }, later(3));
    expect(await monitorGoogleCalendarHealth(pool, later(3))).toEqual({ warningQueued: 0, recoveryQueued: 1 });
    expect(await rows(GOOGLE_CALENDAR_VERIFIED_EVENT_TYPE)).toHaveLength(1);
    const recovery = (await pushes()).find(item => item.calendarHealth?.phase === "recovery")!;
    expect(recovery.recipientAccountId).toBe(ids.owner);
    expect(await calendarHealthPushIsCurrent(pool, warning.calendarHealth!, later(3))).toBe(false);
    expect(await calendarHealthPushIsCurrent(pool, recovery.calendarHealth!, later(3))).toBe(true);
    expect(await monitorGoogleCalendarHealth(pool, later(4))).toEqual({ warningQueued: 0, recoveryQueued: 0 });
    await seedJob("dead_letter", later(5));
    expect(await monitorGoogleCalendarHealth(pool, later(5))).toEqual({ warningQueued: 2, recoveryQueued: 0 });
    expect(await calendarHealthPushIsCurrent(pool, recovery.calendarHealth!, later(5))).toBe(false);
    expect(await calendarHealthPushIsCurrent(pool, warning.calendarHealth!, later(5))).toBe(false);
    expect(await rows(GOOGLE_CALENDAR_HEALTH_EVENT_TYPE)).toHaveLength(1);
  });
});
