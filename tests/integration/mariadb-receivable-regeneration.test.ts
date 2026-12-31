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
import { generateContractMonthReceivable, listFinanceReceivables, voidReceivable } from "@/features/finance/service";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const customerId = "10000000-0000-4000-8000-000000000001";
const contractId = "20000000-0000-4000-8000-000000000001";
const oldVoidedId = "30000000-0000-4000-8000-000000000001";
const augustId = "30000000-0000-4000-8000-000000000002";
const context = { correlationId: "receivable-regeneration-test", now: new Date("2026-10-08T09:00:00.000Z") };

describe.skipIf(!enabled).sequential("receivable regeneration on disposable MariaDB", () => {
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
      const target = migrations.findIndex((migration) => migration.sqlFileName === "0033_receivable_regeneration.sql");
      expect(target).toBe(33);
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations.slice(0, target)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic firm', 'REGEN')", [customerId]);
      const projectId = "70000000-0000-4000-8000-000000000001";
      await connection.execute("INSERT INTO project (id, display_name, short_code, project_type, status) VALUES (?, 'Synthetic project', 'REGEN', 'consulting', 'active')", [projectId]);
      await connection.execute("INSERT INTO customer_project (customer_id, project_id) VALUES (?, ?)", [customerId, projectId]);
      await connection.execute("INSERT INTO consulting_contract (id, customer_id, project_id, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day) VALUES (?, ?, ?, '2026-08-01', '2027-07-31', '250', 'exempt', '0', 5)", [contractId, customerId, projectId]);
      await connection.execute("INSERT INTO receivable (id, customer_id, project_id, contract_id, source_type, period_month, due_on, description, net_amount, vat_amount, total_amount, record_state, void_reason, voided_at_utc, version, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, 'contract_month', '2026-09-01', '2026-10-05', 'Wrong September fee', 100, 0, 100, 'voided', 'Incorrect fee', '2026-10-07 09:00:00', 2, '2026-10-01 09:00:00', '2026-10-07 09:00:00')", [oldVoidedId, customerId, projectId, contractId]);
      await connection.execute("INSERT INTO receivable (id, customer_id, project_id, contract_id, source_type, period_month, due_on, description, net_amount, vat_amount, total_amount) VALUES (?, ?, ?, ?, 'contract_month', '2026-08-01', '2026-09-05', 'Valid August fee', 100, 0, 100)", [augustId, customerId, projectId, contractId]);
      const [server] = await connection.query<RowDataPacket[]>("SELECT VERSION() AS version");
      const sha = (text: string) => createHash("sha256").update(text).digest("hex");
      const outputDirectory = await mkdtemp(path.join(tmpdir(), "portal-receivable-migration-"));
      const bundle = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0033_receivable_regeneration", outputDirectory, targetDatabaseSha256: sha(DB_NAME), serverVersionSha256: sha(server[0].version) });
      const sql = await readFile(path.resolve(bundle.sqlPath), "utf8");
      let success = false;
      for (const line of sql.split(/\r?\n/u).map((value) => value.trim()).filter((value) => value && !value.startsWith("--"))) {
        const [rows] = await connection.query(line);
        if (Array.isArray(rows) && rows.some((row) => (row as RowDataPacket).portal_pusula_incremental_result === "PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK")) success = true;
      }
      expect(success).toBe(true);
      const [old] = await connection.execute<RowDataPacket[]>("SELECT id, total_amount, record_state, void_reason, active_period_month FROM receivable ORDER BY id");
      expect(old).toEqual([
        expect.objectContaining({ id: oldVoidedId, total_amount: "100.0000", record_state: "voided", void_reason: "Incorrect fee", active_period_month: null }),
        expect.objectContaining({ id: augustId, total_amount: "100.0000", record_state: "active", active_period_month: "2026-08-01" }),
      ]);
    } finally { connection.release(); }
  }, 30_000);
  afterAll(async () => { if (pool) await pool.end(); });

  it("recreates the month from the corrected fee and preserves every voided snapshot and audit", async () => {
    const input = { contractId, month: "2026-09" };
    const first = await generateContractMonthReceivable(pool, input, context);
    expect(first.created).toBe(true);
    expect(first.receivable.id).not.toBe(oldVoidedId);
    expect(first.receivable.totalAmount).toBe("250.0000");
    const repeated = await generateContractMonthReceivable(pool, input, context);
    expect(repeated).toMatchObject({ created: false, receivable: { id: first.receivable.id } });
    await voidReceivable(pool, first.receivable.id, { action: "void", version: 1, reason: "Second correction" }, context);
    await pool.query("UPDATE consulting_contract SET monthly_fee_amount = 400");
    const regenerated = await generateContractMonthReceivable(pool, input, context);
    expect(regenerated).toMatchObject({ created: true, receivable: { recordState: "active", totalAmount: "400.0000" } });
    const result = await listFinanceReceivables(pool, { customerId }, context.now);
    expect(result.receivables.filter((record) => record.recordState === "voided")).toHaveLength(2);
    expect(result.summary.totalReceivable).toBe("500.0000");
    expect(result.summary.outstanding).toBe("500.0000");
    const [audit] = await pool.query<RowDataPacket[]>("SELECT action, entity_id FROM audit_event WHERE entity_type = 'receivable'");
    expect(audit).toHaveLength(3);
    expect(audit).toContainEqual(expect.objectContaining({ action: "receivable.voided", entity_id: first.receivable.id }));
    const [old] = await pool.execute<RowDataPacket[]>("SELECT total_amount, void_reason FROM receivable WHERE id = ?", [oldVoidedId]);
    expect(old[0]).toMatchObject({ total_amount: "100.0000", void_reason: "Incorrect fee" });
  });

  it("creates only one active record under concurrent requests and rejects duplicates at the database", async () => {
    const input = { contractId, month: "2026-10" };
    const results = await Promise.all([
      generateContractMonthReceivable(pool, input, context),
      generateContractMonthReceivable(pool, input, context),
    ]);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(results[0].receivable.id).toBe(results[1].receivable.id);
    await expect(pool.execute("INSERT INTO receivable (id, customer_id, project_id, contract_id, source_type, period_month, due_on, description, net_amount, vat_amount, total_amount) SELECT '30000000-0000-4000-8000-000000000003', customer_id, project_id, contract_id, source_type, period_month, due_on, description, net_amount, vat_amount, total_amount FROM receivable WHERE id = ?", [results[0].receivable.id])).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  });
});
