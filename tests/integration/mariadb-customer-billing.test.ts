import { createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// @ts-expect-error The release artifact builder is plain Node ESM.
import { buildPhpMyAdminIncrementalMigrationBundle } from "../../scripts/build-phpmyadmin-incremental-migration.mjs";
// @ts-expect-error The migration contract is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
// The session contract is shared with the migration runner.
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { listCustomerBilling, mutateCustomerBilling, getCustomerReconciliation } from "@/features/finance/customer-billing-service";
import { billingMutationSchema } from "@/features/finance/customer-billing-validation";
import { billingSummary } from "@/features/finance/customer-billing-summary";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const customerId = "10000000-0000-4000-8000-000000000001", otherId = "10000000-0000-4000-8000-000000000002";
const expenseId = "20000000-0000-4000-8000-000000000001", formId = "30000000-0000-4000-8000-000000000001";
const expense = { action: "expense", customerId, id: expenseId, description: "Synthetic travel", incurredOn: "2026-10-05", documentNumber: "EXP-1", netAmount: "100.1234", vatAmount: "20.0247" };
describe.skipIf(!enabled).sequential("customer billing on disposable MariaDB", () => {
  let pool: Pool;
  const mutate = (input: unknown) => mutateCustomerBilling(pool, billingMutationSchema.parse(input), undefined, "customer-billing-disposable-test");
  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" || DB_USER !== "portal_pusula_test" || DB_PASSWORD !== "portal-pusula-local-test-only" || Number(DB_PORT) === 3306) throw new Error("Disposable database required");
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD, dateStrings: true, timezone: "Z", charset: "utf8mb4", connectionLimit: 3 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      const billingIndex = migrations.findIndex((migration) => migration.sqlFileName === "0032_customer_billing.sql");
      if (billingIndex < 0) throw new Error("Billing migration missing");
      for (const migration of migrations.slice(0, billingIndex)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      await connection.execute("INSERT INTO customer (id, display_name, short_code) VALUES (?, 'Synthetic firm', 'BILLING'), (?, 'Other firm', 'OTHER')", [customerId, otherId]);
      const [server] = await connection.query<RowDataPacket[]>("SELECT VERSION() AS version");
      const sha = (text: string) => createHash("sha256").update(text).digest("hex");
      await mkdir("outputs/billing-calendar/db-check", { recursive: true });
      const result = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0032_customer_billing", outputDirectory: path.resolve("outputs/billing-calendar/db-check"), targetDatabaseSha256: sha(DB_NAME), serverVersionSha256: sha(server[0].version) });
      const sql = await readFile(path.resolve(result.sqlPath), "utf8");
      let success = false;
      for (const line of sql.split(/\r?\n/u).map((value) => value.trim()).filter((value) => value && !value.startsWith("--"))) {
        const [rows] = await connection.query(line);
        if (Array.isArray(rows) && rows.some((row) => (row as RowDataPacket).portal_pusula_incremental_result === "PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK")) success = true;
      }
      expect(success).toBe(true);
      for (const migration of migrations.slice(billingIndex + 1)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((value) => value.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      const [customers] = await connection.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM customer");
      expect(Number(customers[0].total)).toBe(2);
      await connection.execute("INSERT INTO consulting_contract (id, customer_id, starts_on, ends_on, monthly_fee_amount, vat_mode, vat_rate, payment_day) VALUES ('40000000-0000-4000-8000-000000000001', ?, '2026-10-16', '2026-10-31', '3100', 'exempt', '0', 5)", [customerId]);
      for (const [suffix, firm, amount, description, dueOn, contractId, period, state] of [
        ["1", customerId, "5000", "Pre-software remaining balance", "2026-08-01", null, null, "active"],
        ["2", customerId, "2000", "Settled prior balance", "2026-09-01", null, null, "active"],
        ["3", customerId, "1600", "October service", "2026-10-05", "40000000-0000-4000-8000-000000000001", "2026-10-01", "active"],
        ["4", customerId, "999", "Voided balance", "2026-07-01", null, null, "voided"],
        ["5", otherId, "900", "Other firm balance", "2026-06-01", null, null, "active"],
      ] as const) {
        const receiptId = `50000000-0000-4000-8000-00000000000${suffix}`;
        await connection.execute("INSERT INTO receivable (id, customer_id, client_operation_key, contract_id, source_type, period_month, due_on, description, net_amount, vat_amount, total_amount, record_state, void_reason, voided_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, IF(?, CURRENT_TIMESTAMP(6), NULL))", [receiptId, firm, contractId ? null : receiptId, contractId, contractId ? "contract_month" : "opening_balance", period, dueOn, description, amount, amount, state, state === "voided" ? "Synthetic void" : null, state === "voided"]);
      }
      for (const [suffix, receiptSuffix, amount, entryType, reversal] of [["1", "1", "500", "collection", null], ["2", "1", "500", "reversal", "60000000-0000-4000-8000-000000000001"], ["3", "2", "2000", "collection", null], ["4", "3", "600", "collection", null]] as const) {
        const collectionId = `60000000-0000-4000-8000-00000000000${suffix}`;
        await connection.execute("INSERT INTO receivable_collection (id, client_operation_key, receivable_id, amount, collected_on, entry_type, reversal_of_id, reversal_reason) VALUES (?, ?, ?, ?, '2026-09-30', ?, ?, ?)", [collectionId, collectionId, `50000000-0000-4000-8000-00000000000${receiptSuffix}`, amount, entryType, reversal, reversal ? "Synthetic reversal" : null]);
      }
    } finally { connection.release(); }
  }, 30_000);
  afterAll(async () => { if (pool) await pool.end(); });
  it("preserves existing firms, prevents duplicate writes, scopes costs and freezes the agreed totals", async () => {
    await mutate(expense); await mutate(expense);
    expect((await listCustomerBilling(pool, otherId, "2026-10")).expenses).toHaveLength(0);
    const data = await listCustomerBilling(pool, customerId, "2026-10");
    expect(data.expenses).toHaveLength(1); expect(data.preview.totalAmount).toBe("1720.1481");
    expect(data.preview.account).toMatchObject({ totalAmount: "8600.0000", collectedAmount: "2600.0000", outstandingAmount: "6000.0000" });
    expect(data.preview.account?.receivables).toHaveLength(3);
    expect(data.preview.lines[0].receivableId).toBe("50000000-0000-4000-8000-000000000003");
    expect(billingSummary(data.preview.lines, data.preview.account).reconciliationAmount).toBe("6120.1481");
    await mutate({ action: "reconcile", customerId, id: formId, month: "2026-10", includeService: true });
    await mutate({ action: "reconcile", customerId, id: formId, month: "2026-10", includeService: true });
    await expect(mutate({ action: "reconcile", customerId, id: "30000000-0000-4000-8000-000000000002", month: "2026-10", includeService: true })).rejects.toThrow("conflict");
    await expect(mutate({ action: "void_expense", customerId, id: expenseId, version: 1, note: "Void" })).rejects.toThrow("conflict");
    await expect(getCustomerReconciliation(pool, otherId, formId)).rejects.toThrow("not_found");
    await pool.query("UPDATE consulting_contract SET monthly_fee_amount = 6200");
    await pool.execute("INSERT INTO receivable_collection (id, client_operation_key, receivable_id, amount, collected_on) VALUES ('60000000-0000-4000-8000-000000000005', '60000000-0000-4000-8000-000000000005', '50000000-0000-4000-8000-000000000001', 100, '2026-10-08')");
    expect((await getCustomerReconciliation(pool, customerId, formId)).snapshot).toMatchObject({ totalAmount: "1720.1481", includeCollections: false, account: { outstandingAmount: "6000.0000" } });
    const refreshed = await listCustomerBilling(pool, customerId, "2026-10");
    expect(refreshed.preview.lines[0].totalAmount).toBe("1600.0000");
    expect(refreshed.preview.account?.outstandingAmount).toBe("5900.0000");
  });
  it("requires the sent and approved stages, rejects stale updates, and records external invoicing without changing the ledger", async () => {
    await expect(mutate({ action: "status", customerId, id: formId, version: 1, status: "invoiced", invoiceNumber: "INV-1" })).rejects.toThrow("conflict");
    await mutate({ action: "status", customerId, id: formId, version: 1, status: "sent" });
    await expect(mutate({ action: "status", customerId, id: formId, version: 1, status: "approved", note: "Firm email" })).rejects.toThrow("conflict");
    await mutate({ action: "status", customerId, id: formId, version: 2, status: "approved", note: "Firm email" });
    await mutate({ action: "status", customerId, id: formId, version: 3, status: "invoiced", invoiceNumber: "INV-1" });
    const form = await getCustomerReconciliation(pool, customerId, formId);
    expect(form).toMatchObject({ status: "invoiced", version: 4, invoiceNumber: "INV-1", note: "Firm email" });
    const [journal] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM __drizzle_migrations"); expect(Number(journal[0].total)).toBe(34);
    const [records] = await pool.query<RowDataPacket[]>("SELECT (SELECT COUNT(*) FROM receivable) AS receivables, (SELECT COUNT(*) FROM finance_transaction) AS movements, (SELECT COUNT(*) FROM audit_event WHERE entity_type IN ('customer_billable_expense','customer_reconciliation')) AS audit");
    expect(records[0]).toMatchObject({ receivables: 5, movements: 0, audit: 5 });
  });
  it("supports balance-only forms and freezes the collection-display choice", async () => {
    const id = "30000000-0000-4000-8000-000000000003";
    await mutate({ action: "reconcile", customerId: otherId, id, month: "2026-10", includeService: false, includeCollections: true });
    expect((await getCustomerReconciliation(pool, otherId, id)).snapshot).toMatchObject({ lines: [], totalAmount: "0.0000", includeCollections: true, account: { outstandingAmount: "900.0000" } });
    await expect(mutate({ action: "reconcile", customerId: otherId, id, month: "2026-10", includeService: false, includeCollections: false })).rejects.toThrow("conflict");
  });
});
