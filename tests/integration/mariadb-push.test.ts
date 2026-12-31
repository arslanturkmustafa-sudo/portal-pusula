import { createECDH, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// @ts-expect-error The migration integrity contract is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { hashPassword } from "@/platform/auth/password";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { getRegistryPool } from "@/platform/workspaces/registry";
import { enrollPushDevice, getPushSettings, listActivePushSubscriptionsForWorkspace,
  revokeCurrentPushDevice, revokePushDeviceForLogout } from "@/platform/push/subscription-service";
import { createWebPushOutboxAdapter } from "@/platform/push/web-push-adapter";
import { PUSH_OUTBOX_EVENT_TYPE, type PushOutboxPayload } from "@/platform/push/outbox-push";
import { enqueueVisitRemindersIfDue } from "@/features/notifications/visit-reminders";
import type { OutboxDelivery } from "@/platform/outbox/dispatcher";
import { claimOutboxEvents, completeOutboxDelivery, enqueueOutboxEventUsingPool } from "@/platform/outbox/repository";
import { EMAIL_OUTBOX_EVENT_TYPE } from "@/platform/email/outbox-email";

const ids = {
  owner: "10000000-0000-4000-8000-000000000001",
  otherOwner: "10000000-0000-4000-8000-000000000002",
  customer: "20000000-0000-4000-8000-000000000001",
  contract: "30000000-0000-4000-8000-000000000001",
  visit: "40000000-0000-4000-8000-000000000001",
};
const owner = { workspaceCode: "default", userAccountId: ids.owner, credentialVersion: 1 };
const otherOwner = { ...owner, userAccountId: ids.otherOwner };
const start = new Date(Math.ceil((Date.now() + 2 * 60 * 60_000) / 60_000) * 60_000);
const enrolledAt = new Date(start.getTime() - 3 * 60 * 60_000);
const businessDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
}).format(start);
const keyPair = createECDH("prime256v1");
keyPair.generateKeys();
const subscription = (label: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/disposable-integration-${label}`,
  keys: { p256dh: keyPair.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") },
});
const delivery = (payload: PushOutboxPayload): OutboxDelivery => ({
  eventType: PUSH_OUTBOX_EVENT_TYPE, schemaVersion: 1, idempotencyKey: "disposable-push-test", payload,
});

describe.skipIf(process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB !== "1").sequential("push on disposable MariaDB", () => {
  let pool: Pool;
  let existingTables: string[];
  let beforeMigration: Record<string, string>;
  let reminderDeviceId: string;
  let fifteenMinutePayload: PushOutboxPayload;

  async function snapshot(): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const table of existingTables) {
      if (!/^[a-z_]+$/u.test(table)) throw new Error("Unexpected disposable table name.");
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT * FROM \`${table}\``);
      const [schema] = await pool.query<RowDataPacket[]>(`SHOW CREATE TABLE \`${table}\``);
      result[table] = createHash("sha256").update(JSON.stringify({
        schema: schema[0]["Create Table"], rows: rows.map((row) => JSON.stringify(row)).sort(),
      })).digest("hex");
    }
    return result;
  }

  async function payloads(): Promise<PushOutboxPayload[]> {
    const [rows] = await pool.execute<RowDataPacket[]>(
      "SELECT payload FROM outbox_event WHERE event_type = ? AND idempotency_key LIKE 'visit-push:%' ORDER BY idempotency_key", [PUSH_OUTBOX_EVENT_TYPE],
    );
    return rows.map((row) => typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload);
  }

  function adapter(now: Date, status = 201) {
    const fetchPush = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
    const push = createWebPushOutboxAdapter({ pool, fetchPush, now: () => now,
      prepareRequest: (input) => ({ endpoint: input.endpoint, method: "POST", headers: {}, body: Buffer.from("synthetic") }),
    });
    return { push, fetchPush };
  }

  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" ||
      DB_USER !== "portal_pusula_test" || DB_PASSWORD !== "portal-pusula-local-test-only" ||
      !Number.isInteger(Number(DB_PORT)) || Number(DB_PORT) < 1024 || Number(DB_PORT) === 3306) {
      throw new Error("A disposable loopback database is required.");
    }
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME,
      user: DB_USER, password: DB_PASSWORD, dateStrings: true, timezone: "Z", charset: "utf8mb4", connectionLimit: 3 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    vi.stubEnv("PUSH_NOTIFICATIONS_ENABLED", "true");
    vi.stubEnv("VAPID_PUBLIC_KEY", keyPair.getPublicKey().toString("base64url"));
    vi.stubEnv("VAPID_PRIVATE_KEY", keyPair.getPrivateKey().toString("base64url"));
    vi.stubEnv("VAPID_SUBJECT", "mailto:disposable@example.invalid");
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const [tables] = await connection.query<RowDataPacket[]>("SHOW TABLES");
      if (tables.length !== 0) throw new Error("Push integration requires an empty disposable database.");
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      const pushMigrationIndex = migrations.findIndex((migration) => migration.sqlFileName === "0036_web_push_subscriptions.sql");
      expect(pushMigrationIndex).toBe(36);
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations.slice(0, pushMigrationIndex)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) {
          await connection.query(statement);
        }
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      const passwordHash = await hashPassword("disposable-push-fixture-only");
      for (const [id, email] of [[ids.owner, "owner@example.invalid"], [ids.otherOwner, "other@example.invalid"]]) {
        await connection.execute(`INSERT INTO user_account
          (id, email, display_name, password_hash, role, password_changed_at_utc)
          VALUES (?, ?, 'Synthetic owner', ?, 'owner', UTC_TIMESTAMP(6))`, [id, email, passwordHash]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic customer', 'PUSH')", [ids.customer]);
      await connection.execute(`INSERT INTO consulting_contract
        (id, customer_id, status, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day)
        VALUES (?, ?, 'active', ?, ?, '100.0000', 'exempt', '0.00', 1)`,
      [ids.contract, ids.customer, `${businessDate.slice(0, 4)}-01-01`, `${businessDate.slice(0, 4)}-12-31`]);
      await connection.execute(`INSERT INTO monthly_visit_commitment
        (id, contract_id, committed_on, internal_planned_at_utc, internal_duration_minutes)
        VALUES (?, ?, ?, ?, 60)`, [ids.visit, ids.contract, businessDate, toUtcDateTime6(start)]);
      const [baselineTables] = await connection.query<RowDataPacket[]>("SHOW TABLES");
      existingTables = baselineTables.map((row) => String(Object.values(row)[0])).filter((name) => name !== "__drizzle_migrations").sort();
      beforeMigration = await snapshot();
      const migration = migrations[pushMigrationIndex];
      const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
      for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) {
        await connection.query(statement);
      }
      await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
    } finally { connection.release(); }
  }, 30_000);

  afterAll(async () => {
    if (pool) { await pool.end(); await getRegistryPool().end(); }
    vi.unstubAllEnvs();
  });

  it("adds only the subscription table while preserving every prior table schema and synthetic row", async () => {
    expect(await snapshot()).toEqual(beforeMigration);
    const [tables] = await pool.query<RowDataPacket[]>("SHOW TABLES");
    expect(tables.map((row) => String(Object.values(row)[0])).sort()).toEqual(
      [...existingTables, "__drizzle_migrations", "web_push_subscription"].sort(),
    );
    const [migrations] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM __drizzle_migrations");
    expect(Number(migrations[0].n)).toBe(37);
  });

  it("claims a newly due push before old email backlog while retaining the default oldest-first order", async () => {
    const now = new Date(Date.now() + 5_000);
    const clock = { now: () => now };
    const queue = (eventType: string, key: string, ageMinutes: number) => enqueueOutboxEventUsingPool(pool, {
      eventType, idempotencyKey: key, schemaVersion: 1, maxAttempts: 5, payload: { fixture: "priority" },
      availableAtUtc: toUtcDateTime6(new Date(now.getTime() - ageMinutes * 60_000)),
    });
    const firstEmail = await queue(EMAIL_OUTBOX_EVENT_TYPE, "priority-old-email-1", 120);
    const push = await queue(PUSH_OUTBOX_EVENT_TYPE, "priority-new-push", 1);
    const options = { batchSize: 1, clock, leaseDurationMs: 30_000, leaseOwner: "push-priority-fixture" };
    const defaultClaim = await claimOutboxEvents(pool, options);
    expect(defaultClaim.map((event) => event.id)).toEqual([firstEmail.id]);
    await completeOutboxDelivery(pool, defaultClaim[0], clock);
    const secondEmail = await queue(EMAIL_OUTBOX_EVENT_TYPE, "priority-old-email-2", 120);
    const prioritized = await claimOutboxEvents(pool, { ...options, priorityEventType: PUSH_OUTBOX_EVENT_TYPE });
    expect(prioritized.map((event) => event.id)).toEqual([push.id]);
    await completeOutboxDelivery(pool, prioritized[0], clock);
    const remaining = await claimOutboxEvents(pool, options);
    expect(remaining.map((event) => event.id)).toEqual([secondEmail.id]);
    await completeOutboxDelivery(pool, remaining[0], clock);
  });

  it("deduplicates endpoints, rotates binding identity, and revokes only the current device on logout", async () => {
    const input = { subscription: subscription("shared-browser") };
    const first = await enrollPushDevice(owner, input, undefined, enrolledAt);
    const second = await enrollPushDevice(owner, input, first.device.id, enrolledAt);
    expect(second.device.id).not.toBe(first.device.id);
    const rebound = await enrollPushDevice(otherOwner, input, second.device.id, enrolledAt);
    const [rows] = await pool.query<RowDataPacket[]>("SELECT id, user_account_id, status FROM web_push_subscription");
    expect(rows).toEqual([{ id: rebound.device.id, user_account_id: otherOwner.userAccountId, status: "active" }]);
    expect((await getPushSettings(owner, rebound.device.id)).device).toBeNull();
    expect((await getPushSettings(otherOwner, rebound.device.id)).device?.id).toBe(rebound.device.id);
    const stale: PushOutboxPayload = { subscriptionId: second.device.id, recipientAccountId: owner.userAccountId,
      workspaceCode: "default", credentialVersion: 1,
      notification: { title: "Test", body: "Synthetic", url: "/gunum", tag: "stale-device",
        expiresAtUtc: new Date(start.getTime() + 60_000).toISOString() } };
    const { push, fetchPush } = adapter(new Date(start.getTime() - 30 * 60_000));
    await push.deliver(delivery(stale));
    expect(fetchPush).not.toHaveBeenCalled();
    await revokeCurrentPushDevice(owner, rebound.device.id);
    expect((await getPushSettings(otherOwner, rebound.device.id)).device?.id).toBe(rebound.device.id);
    vi.stubEnv("PUSH_NOTIFICATIONS_ENABLED", "false");
    await revokePushDeviceForLogout(rebound.device.id);
    vi.stubEnv("PUSH_NOTIFICATIONS_ENABLED", "true");
    expect((await getPushSettings(otherOwner, rebound.device.id)).device).toBeNull();
    const [revoked] = await pool.execute<RowDataPacket[]>("SELECT status FROM web_push_subscription WHERE id = ?", [rebound.device.id]);
    expect(revoked).toEqual([{ status: "revoked" }]);
  });

  it("stores one reminder per 60/15-minute stage despite repeated scheduler calls", async () => {
    reminderDeviceId = (await enrollPushDevice(owner, { subscription: subscription("reminder") }, undefined, enrolledAt)).device.id;
    await enqueueVisitRemindersIfDue(pool, new Date(start.getTime() - 60 * 60_000), "default");
    await enqueueVisitRemindersIfDue(pool, new Date(start.getTime() - 55 * 60_000), "default");
    await enqueueVisitRemindersIfDue(pool, new Date(start.getTime() - 15 * 60_000), "default");
    await enqueueVisitRemindersIfDue(pool, new Date(start.getTime() - 14 * 60_000), "default");
    const saved = await payloads();
    expect(saved).toHaveLength(2);
    expect(saved.map((payload) => payload.visit?.leadMinutes).sort((a, b) => Number(a) - Number(b))).toEqual([15, 60]);
    expect(saved.every((payload) => payload.subscriptionId === reminderDeviceId && payload.workspaceCode === "default")).toBe(true);
    fifteenMinutePayload = saved.find((payload) => payload.visit?.leadMinutes === 15)!;
  });

  it("rechecks real visit state before sending, suppressing cancellation and old schedule payloads", async () => {
    const now = new Date(start.getTime() - 14 * 60_000);
    const { push, fetchPush } = adapter(now);
    await push.deliver(delivery(fifteenMinutePayload));
    expect(fetchPush).toHaveBeenCalledOnce();
    expect((await getPushSettings(owner, reminderDeviceId)).device?.lastAcceptedAtUtc).not.toBeNull();
    await pool.execute("UPDATE monthly_visit_commitment SET resolution_status = 'cancelled_by_agreement', resolution_note = 'Synthetic cancellation' WHERE id = ?", [ids.visit]);
    await push.deliver(delivery(fifteenMinutePayload));
    expect(fetchPush).toHaveBeenCalledOnce();
    const movedStart = new Date(start.getTime() + 30 * 60_000);
    await pool.execute("UPDATE monthly_visit_commitment SET resolution_status = 'planned', resolution_note = NULL, internal_planned_at_utc = ? WHERE id = ?", [toUtcDateTime6(movedStart), ids.visit]);
    await push.deliver(delivery(fifteenMinutePayload));
    expect(fetchPush).toHaveBeenCalledOnce();
    await enqueueVisitRemindersIfDue(pool, new Date(movedStart.getTime() - 60 * 60_000), "default");
    await enqueueVisitRemindersIfDue(pool, new Date(movedStart.getTime() - 15 * 60_000), "default");
    expect(await payloads()).toHaveLength(4);
  });

  it("retires gone browser subscriptions and blocks delivery after account credential changes", async () => {
    const active = await enrollPushDevice(owner, { subscription: subscription("gone") }, undefined, enrolledAt);
    const payload: PushOutboxPayload = { subscriptionId: active.device.id, recipientAccountId: owner.userAccountId,
      workspaceCode: "default", credentialVersion: 1,
      notification: { title: "Test", body: "Synthetic", url: "/gunum", tag: "gone-device",
        expiresAtUtc: new Date(start.getTime() + 60_000).toISOString() } };
    const gone = adapter(new Date(start.getTime() - 10 * 60_000), 410);
    await gone.push.deliver(delivery(payload));
    expect(gone.fetchPush).toHaveBeenCalledOnce();
    expect((await getPushSettings(owner, active.device.id)).device).toBeNull();
    const [retired] = await pool.execute<RowDataPacket[]>("SELECT status, last_error_code FROM web_push_subscription WHERE id = ?", [active.device.id]);
    expect(retired).toEqual([{ status: "expired", last_error_code: "subscription_expired" }]);
    const current = await enrollPushDevice(owner, { subscription: subscription("credential-change") }, undefined, enrolledAt);
    await pool.execute("UPDATE user_account SET credential_version = 2 WHERE id = ?", [owner.userAccountId]);
    const changed = adapter(new Date(start.getTime() - 10 * 60_000));
    await changed.push.deliver(delivery({ ...payload, subscriptionId: current.device.id }));
    expect(changed.fetchPush).not.toHaveBeenCalled();
    expect((await listActivePushSubscriptionsForWorkspace("alpha"))).toEqual([]);
  });
});
