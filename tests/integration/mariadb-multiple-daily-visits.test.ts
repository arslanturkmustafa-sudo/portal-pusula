import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// @ts-expect-error The migration builder is plain Node ESM.
import { buildPhpMyAdminIncrementalMigrationBundle } from "../../scripts/build-phpmyadmin-incremental-migration.mjs";
// @ts-expect-error The migration contract is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { getMonthlyVisitPlan, replaceMonthlyVisitPlan, updateMonthlyVisit } from "@/features/contracts/service";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const customerId = "10000000-0000-4000-8000-000000000001";
const contractId = "20000000-0000-4000-8000-000000000001";
const projectId = "30000000-0000-4000-8000-000000000001";
const completedId = "40000000-0000-4000-8000-000000000001";
const cancelledId = "40000000-0000-4000-8000-000000000002";
const context = { correlationId: "multiple-daily-visits-test" };

describe.skipIf(!enabled).sequential("multiple daily visits on disposable MariaDB", () => {
  let pool: Pool;
  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" || DB_USER !== "portal_pusula_test" || DB_PASSWORD !== "portal-pusula-local-test-only" || !Number(DB_PORT) || Number(DB_PORT) === 3306) {
      throw new Error("Disposable database required");
    }
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD, dateStrings: true, timezone: "Z", charset: "utf8mb4", connectionLimit: 3 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      const target = migrations.findIndex((migration) => migration.sqlFileName === "0034_multiple_daily_visits.sql");
      expect(target).toBe(34);
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations.slice(0, target)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic firm', 'MULTIVISIT')", [customerId]);
      await connection.execute("INSERT INTO project (id, display_name, short_code, project_type, status) VALUES (?, 'Synthetic project', 'MULTIVISIT', 'consulting', 'active')", [projectId]);
      await connection.execute("INSERT INTO customer_project (customer_id, project_id) VALUES (?, ?)", [customerId, projectId]);
      await connection.execute("INSERT INTO consulting_contract (id, customer_id, project_id, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day) VALUES (?, ?, ?, '2026-01-01', '2026-12-31', 100, 'exempt', 0, 5)", [contractId, customerId, projectId]);
      await connection.execute("INSERT INTO monthly_visit_commitment (id, contract_id, committed_on, delivered_on, resolution_status, location_label) VALUES (?, ?, '2026-10-15', '2026-10-15', 'completed', 'Merkez')", [completedId, contractId]);
      await connection.execute("INSERT INTO monthly_visit_commitment (id, contract_id, committed_on, resolution_status, resolution_note) VALUES (?, ?, '2026-10-16', 'cancelled_by_agreement', 'Mutabakat')", [cancelledId, contractId]);
      const [before] = await connection.query<RowDataPacket[]>("SELECT * FROM monthly_visit_commitment ORDER BY id");
      const [server] = await connection.query<RowDataPacket[]>("SELECT VERSION() AS version");
      const sha = (value: string) => createHash("sha256").update(value).digest("hex");
      const outputDirectory = await mkdtemp(path.join(tmpdir(), "portal-multiple-visits-migration-"));
      const bundle = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0034_multiple_daily_visits", outputDirectory, targetDatabaseSha256: sha(DB_NAME), serverVersionSha256: sha(server[0].version) });
      expect(bundle.statementCount).toBe(1);
      const sql = await readFile(path.resolve(bundle.sqlPath), "utf8");
      let success = false;
      for (const line of sql.split(/\r?\n/u).map((value) => value.trim()).filter((value) => value && !value.startsWith("--"))) {
        const [rows] = await connection.query(line);
        if (Array.isArray(rows) && rows.some((row) => (row as RowDataPacket).portal_pusula_incremental_result === "PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK")) success = true;
      }
      expect(success).toBe(true);
      const [after] = await connection.query<RowDataPacket[]>("SELECT * FROM monthly_visit_commitment ORDER BY id");
      expect(after).toEqual(before);
      const [indexes] = await connection.query<RowDataPacket[]>("SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'monthly_visit_commitment'");
      expect(indexes.map((row) => row.INDEX_NAME)).toEqual(expect.arrayContaining(["PRIMARY", "idx_monthly_visit_contract_month"]));
      expect(indexes.map((row) => row.INDEX_NAME)).not.toContain("uq_monthly_visit_contract_day");
    } finally { connection.release(); }
  }, 30_000);
  afterAll(async () => { if (pool) await pool.end(); });

  it("saves and reloads same-day locations and times alongside completed and cancelled visits", async () => {
    const result = await replaceMonthlyVisitPlan(pool, customerId, contractId, "2026-10", {
      visits: [
        { committedOn: "2026-10-15", internalStartTime: "14:00", internalDurationMinutes: 60, locationLabel: "Merkez" },
        { committedOn: "2026-10-15", internalStartTime: null, internalDurationMinutes: null, locationLabel: "Fabrika A" },
        { committedOn: "2026-10-15", internalStartTime: "09:00", internalDurationMinutes: 60, locationLabel: "Merkez" },
        { committedOn: "2026-10-15", internalStartTime: "09:00", internalDurationMinutes: 60, locationLabel: "Fabrika B" },
      ],
    }, context);
    expect(result.visits).toHaveLength(6);
    expect(new Set(result.visits.map((visit) => visit.id)).size).toBe(6);
    expect(result.summary).toMatchObject({ committedVisitCount: 6, completedVisitCount: 1, cancelledVisitCount: 1, unresolvedVisitCount: 4 });
    const loaded = await getMonthlyVisitPlan(pool, customerId, contractId, "2026-10");
    expect(loaded.visits).toEqual(result.visits);
    expect(loaded.visits.slice(0, 3).map((visit) => visit.internalPlannedAtUtc)).toEqual([
      "2026-10-15 06:00:00.000000", "2026-10-15 06:00:00.000000", "2026-10-15 11:00:00.000000",
    ]);
  });

  it("completes one visit and removes another independently without losing its same-day neighbours", async () => {
    const before = await getMonthlyVisitPlan(pool, customerId, contractId, "2026-10");
    const visit = before.visits.find((item) => item.resolutionStatus === "planned" && item.locationLabel === "Merkez")!;
    await updateMonthlyVisit(pool, customerId, contractId, visit.id, { resolutionStatus: "completed", deliveredOn: "2026-10-15", resolutionNote: "Görüşme tamamlandı" }, context);
    const remaining = before.visits.filter((item) => item.resolutionStatus === "planned" && item.id !== visit.id && item.locationLabel !== "Fabrika A");
    const input = { visits: remaining.map((item) => ({ id: item.id, committedOn: item.committedOn, locationLabel: item.locationLabel, internalDurationMinutes: item.internalDurationMinutes, internalStartTime: new Date(item.internalPlannedAtUtc!.replace(" ", "T") + "Z").toLocaleTimeString("en-GB", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit" }) })) };
    const result = await replaceMonthlyVisitPlan(pool, customerId, contractId, "2026-10", input, context);
    expect(result.visits).toHaveLength(5);
    expect(result.visits.find((item) => item.id === completedId)?.resolutionStatus).toBe("completed");
    expect(result.visits.find((item) => item.id === cancelledId)?.resolutionStatus).toBe("cancelled_by_agreement");
    expect(result.visits.find((item) => item.id === visit.id)).toMatchObject({ resolutionStatus: "completed", resolutionNote: "Görüşme tamamlandı" });
    const repeated = await replaceMonthlyVisitPlan(pool, customerId, contractId, "2026-10", input, context);
    expect(repeated.visits).toEqual(result.visits);
    const [audit] = await pool.query<RowDataPacket[]>("SELECT action FROM audit_event WHERE action = 'monthly_visit_plan.replaced'");
    expect(audit).toHaveLength(2);
  });
});
