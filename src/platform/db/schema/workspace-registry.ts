import { sql } from "drizzle-orm";
import { check, datetime, int, mysqlTable, text, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

// Only the primary database is used as the registry. Tenant databases never
// grant their owners access to the primary database or these credentials.
export const workspaceRegistry = mysqlTable("workspace_registry", {
  code: varchar("code", { length: 40 }).primaryKey(),
  displayName: varchar("display_name", { length: 191 }).notNull(),
  databaseName: varchar("database_name", { length: 64 }).notNull(),
  credentials: text("credentials").notNull(),
  status: varchar("status", { length: 16 }).notNull().default("provisioning"),
  version: int("version", { unsigned: true }).notNull().default(1),
  createdAtUtc: datetime("created_at_utc", { fsp: 6, mode: "string" }).notNull().default(sql`CURRENT_TIMESTAMP(6)`),
}, (table) => [
  uniqueIndex("uq_workspace_database").on(table.databaseName),
  check("chk_workspace_code", sql`BINARY ${table.code} REGEXP '^[a-z][a-z0-9-]{2,39}$' AND BINARY ${table.code} <> BINARY 'default'`),
  check("chk_workspace_status", sql`${table.status} IN ('provisioning', 'active', 'disabled')`),
]);
