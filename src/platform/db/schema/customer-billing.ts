import { sql } from "drizzle-orm";
import { char, check, date, datetime, decimal, foreignKey, index, int, json, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { customer } from "./customer";
import type { BillingSnapshot } from "@/features/finance/customer-billing-validation";

export const customerBillableExpense = mysqlTable("customer_billable_expense", {
  id: char("id", { length: 36 }).primaryKey(),
  customerId: char("customer_id", { length: 36 }).notNull(),
  description: varchar("description", { length: 191 }).notNull(),
  incurredOn: date("incurred_on", { mode: "string" }).notNull(),
  documentNumber: varchar("document_number", { length: 64 }).notNull().default(""),
  netAmount: decimal("net_amount", { precision: 19, scale: 4 }).notNull(),
  vatAmount: decimal("vat_amount", { precision: 19, scale: 4 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("active"),
  voidReason: varchar("void_reason", { length: 1000 }),
  version: int("version", { unsigned: true }).notNull().default(1),
  createdAtUtc: datetime("created_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`),
  updatedAtUtc: datetime("updated_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`),
}, (t) => [
  foreignKey({ name: "fk_customer_billable_expense_customer", columns: [t.customerId], foreignColumns: [customer.id] }).onDelete("restrict").onUpdate("restrict"),
  index("idx_customer_billable_expense_date").on(t.customerId, t.incurredOn),
  check("chk_customer_billable_expense_amounts", sql`${t.netAmount} >= 0 AND ${t.vatAmount} >= 0 AND ${t.netAmount} + ${t.vatAmount} > 0 AND ${t.netAmount} + ${t.vatAmount} <= 999999999999999.9999`),
  check("chk_customer_billable_expense_status", sql`BINARY ${t.status} IN (BINARY 'active', BINARY 'voided') AND ((${t.status} = 'active' AND ${t.voidReason} IS NULL) OR (${t.status} = 'voided' AND CHAR_LENGTH(${t.voidReason}) > 0)) AND ${t.version} >= 1`),
]);

export const customerReconciliation = mysqlTable("customer_reconciliation", {
  id: char("id", { length: 36 }).primaryKey(),
  customerId: char("customer_id", { length: 36 }).notNull(),
  periodMonth: date("period_month", { mode: "string" }).notNull(),
  snapshot: json("snapshot").$type<BillingSnapshot>().notNull(),
  status: varchar("status", { length: 16 }).notNull().default("draft"),
  responseNote: varchar("response_note", { length: 1000 }).notNull().default(""),
  invoiceNumber: varchar("invoice_number", { length: 64 }).notNull().default(""),
  version: int("version", { unsigned: true }).notNull().default(1),
  createdAtUtc: datetime("created_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`),
  updatedAtUtc: datetime("updated_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`),
}, (t) => [
  foreignKey({ name: "fk_customer_reconciliation_customer", columns: [t.customerId], foreignColumns: [customer.id] }).onDelete("restrict").onUpdate("restrict"),
  index("idx_customer_reconciliation_period").on(t.customerId, t.periodMonth),
  check("chk_customer_reconciliation_status", sql`BINARY ${t.status} IN (BINARY 'draft', BINARY 'sent', BINARY 'approved', BINARY 'rejected', BINARY 'invoiced', BINARY 'cancelled') AND ${t.version} >= 1 AND (${t.status} <> 'invoiced' OR CHAR_LENGTH(${t.invoiceNumber}) > 0)`),
]);
