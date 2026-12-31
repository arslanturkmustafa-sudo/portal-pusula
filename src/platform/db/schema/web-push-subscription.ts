import { sql } from "drizzle-orm";
import { char, check, datetime, index, int, mysqlTable, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

// Device ownership is stored only in the primary registry DB. An account ID
// belongs to its named workspace DB and is revalidated before every send.
export const webPushSubscription = mysqlTable("web_push_subscription", {
  id: char("id", { length: 36 }).primaryKey(),
  endpointHash: char("endpoint_hash", { length: 64 }).notNull(),
  workspaceCode: varchar("workspace_code", { length: 40 }).notNull(),
  userAccountId: char("user_account_id", { length: 36 }).notNull(),
  credentialVersion: int("credential_version", { unsigned: true }).notNull(),
  endpoint: varchar("endpoint", { length: 2048 }).notNull(),
  p256dh: varchar("p256dh", { length: 87 }).notNull(),
  auth: varchar("auth", { length: 22 }).notNull(),
  vapidKeyId: char("vapid_key_id", { length: 16 }).notNull(),
  label: varchar("label", { length: 80 }).notNull(),
  status: varchar("status", { length: 16 }).default("active").notNull(),
  expirationAtUtc: datetime("expiration_at_utc", { fsp: 6, mode: "string" }),
  lastAcceptedAtUtc: datetime("last_accepted_at_utc", { fsp: 6, mode: "string" }),
  lastErrorCode: varchar("last_error_code", { length: 32 }),
  lastTestAtUtc: datetime("last_test_at_utc", { fsp: 6, mode: "string" }),
  createdAtUtc: datetime("created_at_utc", { fsp: 6, mode: "string" }).default(sql`CURRENT_TIMESTAMP(6)`).notNull(),
  updatedAtUtc: datetime("updated_at_utc", { fsp: 6, mode: "string" }).default(sql`CURRENT_TIMESTAMP(6)`).notNull(),
}, (table) => [
  uniqueIndex("uq_web_push_endpoint_hash").on(table.endpointHash),
  index("idx_web_push_recipient").on(table.workspaceCode, table.userAccountId, table.status),
  check("chk_web_push_identity", sql`OCTET_LENGTH(${table.id}) = 36
    AND BINARY ${table.id} REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND OCTET_LENGTH(${table.userAccountId}) = 36
    AND BINARY ${table.userAccountId} REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND BINARY ${table.endpointHash} REGEXP '^[0-9a-f]{64}$'
    AND BINARY ${table.workspaceCode} REGEXP '^[a-z][a-z0-9-]{2,39}$'
    AND BINARY ${table.vapidKeyId} REGEXP '^[0-9a-f]{16}$'`),
  check("chk_web_push_state", sql`BINARY ${table.status} IN ('active', 'revoked', 'expired')
    AND ${table.credentialVersion} >= 1 AND CHAR_LENGTH(TRIM(${table.label})) BETWEEN 1 AND 80`),
  check("chk_web_push_keys", sql`CHAR_LENGTH(${table.endpoint}) BETWEEN 10 AND 2048
    AND CHAR_LENGTH(${table.p256dh}) = 87 AND CHAR_LENGTH(${table.auth}) = 22`),
  check("chk_web_push_timeline", sql`${table.createdAtUtc} <= ${table.updatedAtUtc}`),
]);

export type WebPushSubscriptionRecord = typeof webPushSubscription.$inferSelect;
