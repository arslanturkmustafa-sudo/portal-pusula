import { readFile } from "node:fs/promises";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const configuration = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/platform/config/google-calendar-env", () => ({ getGoogleCalendarEnvironment: () => configuration.enabled
  ? { enabled: true, configurationId: "a".repeat(64), calendarId: "synthetic@group.calendar.google.com",
    serviceAccountEmail: "synthetic@fixture.iam.gserviceaccount.com", privateKey: "synthetic-fixture-not-a-key" }
  : { enabled: false } }));
// @ts-expect-error The migration integrity contract is plain Node ESM.
import { assertAppliedMigrationIntegrity, readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { dispatchOutboxBatch } from "@/platform/outbox/dispatcher";
import { claimOutboxEvents, completeOutboxDelivery, enqueueOutboxEventUsingPool } from "@/platform/outbox/repository";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE } from "@/platform/google-calendar/sync-outbox";
import { getCalendarSourceSnapshot } from "@/platform/google-calendar/sync-repository";
import { getGoogleCalendarSyncStatus, prepareGoogleCalendarSync } from "@/platform/google-calendar/sync-service";
import { getGoogleCalendarDiagnosticsHistory } from "@/platform/google-calendar/diagnostics-repository";
import { requestManualGoogleCalendarSync } from "@/platform/google-calendar/manual-sync";
import { createGoogleCalendarSyncOutboxAdapter, portalCalendarVisitUid } from "@/platform/google-calendar/sync-adapter";
import type { GoogleCalendarClient, GoogleCalendarEvent } from "@/platform/google-calendar/types";
import { toUtcDateTime6 } from "@/platform/jobs/time";

const ids = { customer: "10000000-0000-4000-8000-000000000001", contract: "20000000-0000-4000-8000-000000000002",
  visit: "30000000-0000-4000-8000-000000000003", unscheduled: "40000000-0000-4000-8000-000000000004" };
const configurationId = "a".repeat(64);
// A future, stable hour keeps test lease timestamps after server-created rows
// and both same-hour enqueue calls inside the same idempotency bucket.
const now = new Date(Math.ceil((Date.now() + 5 * 60_000) / 3_600_000) * 3_600_000 + 5 * 60_000);
const backoffPolicy = { baseDelayMs: 1_000, maximumDelayMs: 60_000 };

describe.skipIf(process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB !== "1").sequential("Google Calendar synchronization on disposable MariaDB", () => {
  let pool: Pool;

  function remoteCalendar() {
    const events = new Map<string, GoogleCalendarEvent>([["manual1", { id: "manual1", etag: "manual-etag", status: "confirmed",
      iCalUID: portalCalendarVisitUid(ids.visit), summary: "Synthetic imported event",
      start: { dateTime: "2026-11-19T10:00:00+03:00" }, end: { dateTime: "2026-11-19T11:00:00+03:00" } }]]);
    const deleted = new Set<string>();
    const client: GoogleCalendarClient = {
      listEvents: vi.fn(async () => [...events.values()]),
      insertEvent: vi.fn(async (id, body) => {
        if (events.has(id) || deleted.has(id)) throw new Error("Synthetic duplicate event.");
        const event = { ...body, id, etag: `new-${id}`, iCalUID: `${id}@google.com` }; events.set(id, event); return event;
      }),
      updateEvent: vi.fn(async (id, body, etag) => {
        if (events.get(id)?.etag !== etag) throw new Error("Synthetic precondition failed.");
        const event = { ...events.get(id)!, ...body, etag: `${etag}-next` }; events.set(id, event); return event;
      }),
      deleteEvent: vi.fn(async (id, etag) => {
        if (events.get(id)?.etag !== etag) throw new Error("Synthetic precondition failed.");
        events.delete(id); deleted.add(id);
      }),
    };
    return { client, events, deleted };
  }

  async function queuedRows() {
    const [rows] = await pool.execute<RowDataPacket[]>("SELECT id, payload, status FROM outbox_event WHERE event_type = ? ORDER BY created_at_utc, id", [GOOGLE_CALENDAR_SYNC_EVENT_TYPE]);
    return rows.map((row) => ({ id: String(row.id), status: String(row.status),
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload }));
  }
  async function synchronize(client: GoogleCalendarClient) {
    await prepareGoogleCalendarSync(pool, now);
    const adapter = createGoogleCalendarSyncOutboxAdapter({ pool, createClient: () => client });
    return dispatchOutboxBatch(pool, { adapters: new Map([[GOOGLE_CALENDAR_SYNC_EVENT_TYPE, adapter]]), backoffPolicy,
      batchSize: 1, clock: { now: () => now }, leaseDurationMs: 30_000, leaseOwner: "google-calendar-fixture",
      eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE] });
  }

  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" || DB_USER !== "portal_pusula_test"
      || DB_PASSWORD !== "portal-pusula-local-test-only" || !Number.isInteger(Number(DB_PORT)) || Number(DB_PORT) < 1024 || Number(DB_PORT) === 3306) {
      throw new Error("A disposable loopback database is required.");
    }
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD,
      timezone: "Z", charset: "utf8mb4", dateStrings: true, connectionLimit: 3 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const [existing] = await connection.query<RowDataPacket[]>("SHOW TABLES");
      if (existing.length) throw new Error("Google Calendar integration requires an empty disposable database.");
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((part) => part.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic calendar customer', 'GCAL')", [ids.customer]);
      await connection.execute(`INSERT INTO consulting_contract
        (id, customer_id, status, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day)
        VALUES (?, ?, 'active', '2026-01-01', '2026-12-31', '100.0000', 'exempt', '0.00', 1)`, [ids.contract, ids.customer]);
      await connection.execute(`INSERT INTO monthly_visit_commitment
        (id, contract_id, committed_on, internal_planned_at_utc, internal_duration_minutes)
        VALUES (?, ?, '2026-11-19', '2026-11-19 07:00:00.000000', 60)`, [ids.visit, ids.contract]);
      await connection.execute("INSERT INTO monthly_visit_commitment (id, contract_id, committed_on) VALUES (?, ?, '2026-11-20')", [ids.unscheduled, ids.contract]);
    } finally { connection.release(); }
  }, 30_000);
  beforeEach(async () => {
    configuration.enabled = true;
    await pool.execute("DELETE FROM outbox_event");
    await pool.execute("UPDATE customer SET display_name = 'Synthetic calendar customer', version = 1 WHERE id = ?", [ids.customer]);
    await pool.execute(`UPDATE monthly_visit_commitment SET resolution_status = 'planned', resolution_note = NULL, delivered_on = NULL,
      internal_planned_at_utc = '2026-11-19 07:00:00.000000', internal_duration_minutes = 60 WHERE id = ?`, [ids.visit]);
  });
  afterAll(async () => { if (pool) await pool.end(); });

  it("reads a complete source including unscheduled rows and preserves the existing migration chain", async () => {
    const source = await getCalendarSourceSnapshot(pool);
    expect(source.complete).toBe(true); expect(source.visits).toHaveLength(2);
    expect(source.visits.find((visit) => visit.visitId === ids.visit)).toMatchObject({ startsAtUtc: "2026-11-19T07:00:00.000Z", durationMinutes: 60, sourceActive: true });
    expect(source.visits.find((visit) => visit.visitId === ids.unscheduled)?.startsAtUtc).toBeNull();
    const expected = await readExpectedMigrations(path.resolve("drizzle"));
    await assertAppliedMigrationIntegrity(pool, expected, { requireComplete: true });
  });
  it("deduplicates a source/hour generation and detects same-hour parent A->B->A revisions", async () => {
    await prepareGoogleCalendarSync(pool, now); await prepareGoogleCalendarSync(pool, new Date(now.getTime() + 60_000));
    expect(await queuedRows()).toHaveLength(1);
    const firstHash = (await queuedRows())[0].payload.sourceHash;
    await pool.execute("UPDATE customer SET display_name = 'Synthetic renamed customer', version = version + 1 WHERE id = ?", [ids.customer]);
    await prepareGoogleCalendarSync(pool, now);
    await pool.execute("UPDATE customer SET display_name = 'Synthetic calendar customer', version = version + 1 WHERE id = ?", [ids.customer]);
    await prepareGoogleCalendarSync(pool, now);
    const rows = await queuedRows(); expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.payload.sourceHash)).size).toBe(3); expect(rows.at(-1)?.payload.sourceHash).not.toBe(firstHash);
  });
  it("reconciles a legacy generation once in the same hour using the verified-health revision", async () => {
    const source = await getCalendarSourceSnapshot(pool);
    const generation = { workspaceCode: "default", configurationId, sourceHash: source.sourceHash,
      sourceCount: source.visits.length, hourBucket: Math.floor(now.getTime() / 3_600_000) };
    const legacyKey = `gcal:${configurationId}:${source.sourceHash}:${generation.hourBucket}`;
    const currentKey = `gcal:r3:${configurationId}:${source.sourceHash}:${generation.hourBucket}`;
    const legacy = await enqueueOutboxEventUsingPool(pool, { eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE,
      idempotencyKey: legacyKey, schemaVersion: 1, maxAttempts: 5, payload: generation, availableAtUtc: toUtcDateTime6(now) });
    await pool.execute("UPDATE outbox_event SET status = 'dead_letter', attempt_count = max_attempts, last_error_code = 'delivery_failed' WHERE id = ?", [legacy.id]);
    await prepareGoogleCalendarSync(pool, now);
    await prepareGoogleCalendarSync(pool, new Date(now.getTime() + 60_000));
    const rows = await queuedRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === legacy.id)?.status).toBe("dead_letter");
    expect(rows.find((row) => row.id !== legacy.id)).toMatchObject({ status: "pending", payload: generation });
    const [keys] = await pool.execute<RowDataPacket[]>("SELECT idempotency_key FROM outbox_event WHERE event_type = ? ORDER BY idempotency_key", [GOOGLE_CALENDAR_SYNC_EVENT_TYPE]);
    expect(keys.map((row) => String(row.idempotency_key)).sort()).toEqual([legacyKey, currentKey].sort());
    expect(currentKey.length).toBeLessThanOrEqual(191);
    const remote = remoteCalendar();
    expect((await synchronize(remote.client)).delivered).toBe(1);
    expect(remote.client.updateEvent).toHaveBeenCalledOnce();
    await prepareGoogleCalendarSync(pool, new Date(now.getTime() + 120_000));
    expect(await queuedRows()).toHaveLength(2);
  });
  it("adopts the existing imported event, maps real outbox status, and filters old-configuration successes", async () => {
    const remote = remoteCalendar(); const before = await getCalendarSourceSnapshot(pool);
    const result = await synchronize(remote.client);
    expect(result.delivered).toBe(1); expect(remote.client.insertEvent).not.toHaveBeenCalled(); expect(remote.client.updateEvent).toHaveBeenCalledOnce();
    expect(remote.events.size).toBe(1); expect(remote.events.get("manual1")?.extendedProperties?.private?.portalVisitId).toBe(ids.visit);
    expect(await getCalendarSourceSnapshot(pool)).toEqual(before);
    expect(await getGoogleCalendarSyncStatus(pool, configurationId)).toMatchObject({ status: "synced", lastSyncedAtUtc: expect.stringMatching(/Z$/u) });
    expect(await getGoogleCalendarSyncStatus(pool, "b".repeat(64))).toEqual({ status: "pending", lastSyncedAtUtc: null });
  });
  it("reads redacted diagnostic history across a source change without losing the earlier successful timestamp", async () => {
    const originalSource = await getCalendarSourceSnapshot(pool);
    expect(await getGoogleCalendarDiagnosticsHistory(pool, configurationId, originalSource.sourceHash))
      .toEqual({ latest: null, lastSuccessfulAtUtc: null });
    await synchronize(remoteCalendar().client);
    const successful = await getGoogleCalendarDiagnosticsHistory(pool, configurationId, originalSource.sourceHash);
    expect(successful).toMatchObject({ latest: { status: "delivered", attemptCount: 1, maxAttempts: 5,
      deliveredAtUtc: now.toISOString(), lastErrorCode: null, matchesCurrentSource: true }, lastSuccessfulAtUtc: now.toISOString() });

    await pool.execute("UPDATE customer SET version = version + 1 WHERE id = ?", [ids.customer]);
    const changedSource = await getCalendarSourceSnapshot(pool);
    const previousGeneration = await getGoogleCalendarDiagnosticsHistory(pool, configurationId, changedSource.sourceHash);
    expect(previousGeneration.latest?.matchesCurrentSource).toBe(false);
    expect(previousGeneration.lastSuccessfulAtUtc).toBe(now.toISOString());
    await prepareGoogleCalendarSync(pool, now);
    const next = (await queuedRows()).find((row) => row.payload.sourceHash === changedSource.sourceHash)!;
    const failureAt = new Date(now.getTime() + 60_000);
    const rawError = "synthetic-provider-body-must-not-leak";
    await pool.execute(`UPDATE outbox_event SET status = 'dead_letter', attempt_count = max_attempts,
      last_error_code = ?, created_at_utc = ?, updated_at_utc = ? WHERE id = ?`,
    [rawError, toUtcDateTime6(failureAt), toUtcDateTime6(failureAt), next.id]);
    const failure = await getGoogleCalendarDiagnosticsHistory(pool, configurationId, changedSource.sourceHash);
    expect(failure).toEqual({ latest: { status: "dead_letter", attemptCount: 5, maxAttempts: 5,
      createdAtUtc: failureAt.toISOString(), updatedAtUtc: failureAt.toISOString(), deliveredAtUtc: null,
      lastErrorCode: "unexpected_error", matchesCurrentSource: true }, lastSuccessfulAtUtc: now.toISOString() });
    const serialized = JSON.stringify(failure);
    for (const privateValue of [rawError, configurationId, changedSource.sourceHash, next.id]) expect(serialized).not.toContain(privateValue);
    expect(await getGoogleCalendarDiagnosticsHistory(pool, "b".repeat(64), changedSource.sourceHash))
      .toEqual({ latest: null, lastSuccessfulAtUtc: null });
  });
  it("updates time, cancels and reopens the same visit without reusing Google's deleted ID", async () => {
    const remote = remoteCalendar(); await synchronize(remote.client);
    await pool.execute("UPDATE monthly_visit_commitment SET internal_planned_at_utc = '2026-11-19 08:00:00.000000', updated_at_utc = DATE_ADD(updated_at_utc, INTERVAL 1 SECOND) WHERE id = ?", [ids.visit]);
    await synchronize(remote.client); expect(remote.events.get("manual1")?.start?.dateTime).toBe("2026-11-19T08:00:00.000Z");
    await pool.execute("UPDATE monthly_visit_commitment SET resolution_status = 'cancelled_by_agreement', resolution_note = 'Synthetic cancellation', updated_at_utc = DATE_ADD(updated_at_utc, INTERVAL 1 SECOND) WHERE id = ?", [ids.visit]);
    await synchronize(remote.client); expect(remote.events.size).toBe(0);
    await pool.execute("UPDATE monthly_visit_commitment SET resolution_status = 'planned', resolution_note = NULL, updated_at_utc = DATE_ADD(updated_at_utc, INTERVAL 1 SECOND) WHERE id = ?", [ids.visit]);
    await synchronize(remote.client); expect(remote.events.size).toBe(1); expect([...remote.events.keys()][0]).toMatch(/^[0-9a-f]{64}$/u);
  });
  it("records provider failure as retrying and leaves current configuration pending when source changes", async () => {
    const remote = remoteCalendar(); vi.mocked(remote.client.listEvents).mockRejectedValueOnce(new Error("Synthetic unavailable provider."));
    expect((await synchronize(remote.client)).retried).toBe(1);
    expect(await getGoogleCalendarSyncStatus(pool, configurationId)).toEqual({ status: "retrying", lastSyncedAtUtc: null });
    await pool.execute("UPDATE customer SET version = version + 1 WHERE id = ?", [ids.customer]);
    expect(await getGoogleCalendarSyncStatus(pool, configurationId)).toEqual({ status: "pending", lastSyncedAtUtc: null });
  });
  it("isolates the calendar claim filter from prioritized push and oldest mail", async () => {
    await prepareGoogleCalendarSync(pool, now);
    for (const [eventType, key, ageMinutes] of [["email.send.v1", "gcal-filter-mail", 120], ["push.send.v1", "gcal-filter-push", 1]] as const) {
      await enqueueOutboxEventUsingPool(pool, { eventType, idempotencyKey: key, schemaVersion: 1, maxAttempts: 5,
        payload: { synthetic: true }, availableAtUtc: toUtcDateTime6(new Date(now.getTime() - ageMinutes * 60_000)) });
    }
    const options = { batchSize: 1, clock: { now: () => now }, leaseDurationMs: 30_000, leaseOwner: "calendar-filter-fixture" };
    const phone = await claimOutboxEvents(pool, { ...options, excludedEventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE], priorityEventType: "push.send.v1" });
    expect(phone[0].eventType).toBe("push.send.v1"); await completeOutboxDelivery(pool, phone[0], options.clock);
    const calendar = await claimOutboxEvents(pool, { ...options, eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE] });
    expect(calendar[0].eventType).toBe(GOOGLE_CALENDAR_SYNC_EVENT_TYPE); await completeOutboxDelivery(pool, calendar[0], options.clock);
    const remaining = await claimOutboxEvents(pool, options); expect(remaining[0].eventType).toBe("email.send.v1");
  });
  it("does not enqueue Google work while disabled or for a tenant workspace", async () => {
    configuration.enabled = false;
    expect(await prepareGoogleCalendarSync(pool, now)).toBe(false);
    configuration.enabled = true;
    expect(await prepareGoogleCalendarSync(pool, now, "another")).toBe(false);
    expect(await queuedRows()).toHaveLength(0);
  });
  it("serializes manual clicks with a true sixty-second cooldown across minute boundaries and takes a fresh next snapshot", async () => {
    await prepareGoogleCalendarSync(pool, now);
    const original = (await queuedRows())[0];
    await pool.execute("UPDATE outbox_event SET status = 'dead_letter', attempt_count = max_attempts WHERE id = ?", [original.id]);
    const firstClick = new Date(now.getTime() + 59_000);
    const concurrent = await Promise.all([requestManualGoogleCalendarSync(pool, firstClick),
      requestManualGoogleCalendarSync(pool, firstClick), requestManualGoogleCalendarSync(pool, firstClick)]);
    expect(concurrent.map(item => item.status).sort()).toEqual(["cooldown", "cooldown", "queued"]);
    expect(concurrent.filter(item => item.status === "cooldown").every(item => item.retryAfterSeconds === 60)).toBe(true);
    expect(await requestManualGoogleCalendarSync(pool, new Date(now.getTime() + 60_000)))
      .toEqual({ status: "cooldown", retryAfterSeconds: 59 });
    expect(await queuedRows()).toHaveLength(2);
    await pool.execute("UPDATE customer SET display_name = 'Synthetic manual change', version = version + 1 WHERE id = ?", [ids.customer]);
    const current = await getCalendarSourceSnapshot(pool);
    expect(await requestManualGoogleCalendarSync(pool, new Date(now.getTime() + 119_000)))
      .toEqual({ status: "queued", retryAfterSeconds: 60 });
    const [manual] = await pool.execute<RowDataPacket[]>("SELECT payload FROM outbox_event WHERE event_type = ? AND idempotency_key LIKE 'gcal-manual:%' ORDER BY created_at_utc, id",
      [GOOGLE_CALENDAR_SYNC_EVENT_TYPE]);
    expect(manual).toHaveLength(2);
    const generations = manual.map(row => typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload);
    expect(new Set(generations.map(item => item.sourceHash))).toEqual(new Set([original.payload.sourceHash, current.sourceHash]));
    expect(generations.every(item => item.hourBucket === Math.floor(now.getTime() / 3_600_000))).toBe(true);
    expect((await queuedRows()).find(item => item.id === original.id)?.status).toBe("dead_letter");
    const [receipts] = await pool.execute<RowDataPacket[]>("SELECT status, attempt_count FROM outbox_event WHERE event_type = 'google_calendar.manual.v1'");
    expect(receipts).toHaveLength(1); expect(receipts[0]).toMatchObject({ status: "delivered", attempt_count: 0 });
  });
  it("prioritizes one manual claim ahead of an old retry while preserving active leases and default ordering", async () => {
    await prepareGoogleCalendarSync(pool, now);
    const options = { batchSize: 1, clock: { now: () => now }, leaseDurationMs: 60_000, leaseOwner: "manual-existing-lease" };
    const held = (await claimOutboxEvents(pool, { ...options, eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE] }))[0];
    const leaseQuery = "SELECT status, attempt_count, lease_owner, lease_token, lease_expires_at_utc FROM outbox_event WHERE id = ?";
    const [before] = await pool.execute<RowDataPacket[]>(leaseQuery, [held.id]);
    const source = await getCalendarSourceSnapshot(pool);
    const oldTime = new Date(now.getTime() - 2 * 3_600_000);
    const old = await enqueueOutboxEventUsingPool(pool, { eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE, schemaVersion: 1,
      idempotencyKey: "manual-priority-old-retry", maxAttempts: 5, availableAtUtc: toUtcDateTime6(oldTime),
      payload: { workspaceCode: "default", configurationId, sourceHash: source.sourceHash, sourceCount: source.visits.length,
        hourBucket: Math.floor(oldTime.getTime() / 3_600_000) } });
    await pool.execute("UPDATE outbox_event SET status = 'retry', attempt_count = 1, created_at_utc = ?, updated_at_utc = ? WHERE id = ?",
      [toUtcDateTime6(oldTime), toUtcDateTime6(oldTime), old.id]);
    const oldManualIds: string[] = [];
    for (const [index, status] of ["pending", "retry"].entries()) {
      const oldManualTime = new Date(oldTime.getTime() + (index + 1) * 60_000);
      const prior = await enqueueOutboxEventUsingPool(pool, { eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE, schemaVersion: 1,
        idempotencyKey: `gcal-manual:${configurationId}:${Math.floor(oldManualTime.getTime() / 60_000)}`,
        maxAttempts: 5, availableAtUtc: toUtcDateTime6(oldManualTime),
        payload: { workspaceCode: "default", configurationId, sourceHash: source.sourceHash, sourceCount: source.visits.length,
          hourBucket: Math.floor(oldManualTime.getTime() / 3_600_000) } });
      await pool.execute("UPDATE outbox_event SET status = ?, attempt_count = ?, created_at_utc = ?, updated_at_utc = ? WHERE id = ?",
        [status, index, toUtcDateTime6(oldManualTime), toUtcDateTime6(oldManualTime), prior.id]);
      oldManualIds.push(prior.id);
    }
    expect((await requestManualGoogleCalendarSync(pool, now)).status).toBe("queued");
    const manual = await claimOutboxEvents(pool, { ...options, eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE],
      priorityIdempotencyKeyPrefix: "gcal-manual:" });
    expect(manual).toHaveLength(1);
    expect(manual[0].idempotencyKey).toBe(`gcal-manual:${configurationId}:${Math.floor(now.getTime() / 60_000)}`);
    const [after] = await pool.execute<RowDataPacket[]>(leaseQuery, [held.id]);
    expect(after).toEqual(before);
    const [retry] = await pool.execute<RowDataPacket[]>("SELECT status, attempt_count FROM outbox_event WHERE id = ?", [old.id]);
    expect(retry[0]).toMatchObject({ status: "retry", attempt_count: 1 });
    for (const [index, id] of oldManualIds.entries()) {
      const [prior] = await pool.execute<RowDataPacket[]>("SELECT status, attempt_count FROM outbox_event WHERE id = ?", [id]);
      expect(prior[0]).toMatchObject({ status: index === 0 ? "pending" : "retry", attempt_count: index });
    }
    await completeOutboxDelivery(pool, manual[0], options.clock);
    const ordinary = await claimOutboxEvents(pool, { ...options, eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE] });
    expect(ordinary[0].id).toBe(old.id);
  });
  it("refuses a nonprimary manual context before connecting and refuses disabled configuration without queue changes", async () => {
    const wrongPool = mysql.createPool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
      database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD, connectionLimit: 1 });
    registerMySqlPoolDatabase(wrongPool, "synthetic_nonprimary_database");
    const connect = vi.spyOn(wrongPool, "getConnection");
    try {
      await expect(requestManualGoogleCalendarSync(wrongPool, now)).rejects.toThrow();
      expect(connect).not.toHaveBeenCalled();
    } finally { await wrongPool.end(); }
    configuration.enabled = false;
    await expect(requestManualGoogleCalendarSync(pool, now)).rejects.toThrow();
    expect(await queuedRows()).toHaveLength(0);
    const [receipts] = await pool.execute<RowDataPacket[]>("SELECT id FROM outbox_event WHERE event_type = 'google_calendar.manual.v1'");
    expect(receipts).toHaveLength(0);
  });
});
