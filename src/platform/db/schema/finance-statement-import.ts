import { sql } from "drizzle-orm";
import {
  check,
  customType,
  date,
  datetime,
  decimal,
  foreignKey,
  index,
  mysqlTable,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";

import { financeAccount } from "./finance-account";
import { creditCard } from "./finance-spending";

const asciiChar = customType<{ data: string; config: { length: number }; configRequired: true }>({
  dataType: (config) => `char(${config.length}) CHARACTER SET ascii COLLATE ascii_bin`,
});

export const financeStatementRow = mysqlTable("finance_statement_row", {
  id: asciiChar("id", { length: 36 }).primaryKey(),
  bankAccountId: asciiChar("bank_account_id", { length: 36 }),
  creditCardId: asciiChar("credit_card_id", { length: 36 }),
  fingerprint: asciiChar("fingerprint", { length: 64 }).notNull(),
  occurredOn: date("occurred_on", { mode: "string" }).notNull(),
  description: varchar("description", { length: 500 }).notNull(),
  amount: decimal("amount", { precision: 19, scale: 4 }).notNull(),
  currency: asciiChar("currency", { length: 3 }).notNull(),
  createdAtUtc: datetime("created_at_utc", { fsp: 6, mode: "string" })
    .default(sql`CURRENT_TIMESTAMP(6)`)
    .notNull(),
}, (table) => [
  foreignKey({
    name: "fk_finance_statement_row_bank",
    columns: [table.bankAccountId],
    foreignColumns: [financeAccount.id],
  }).onDelete("restrict").onUpdate("restrict"),
  foreignKey({
    name: "fk_finance_statement_row_card",
    columns: [table.creditCardId],
    foreignColumns: [creditCard.id],
  }).onDelete("restrict").onUpdate("restrict"),
  uniqueIndex("uq_finance_statement_row_bank").on(table.bankAccountId, table.fingerprint),
  uniqueIndex("uq_finance_statement_row_card").on(table.creditCardId, table.fingerprint),
  index("idx_finance_statement_row_bank_date").on(table.bankAccountId, table.occurredOn, table.id),
  index("idx_finance_statement_row_card_date").on(table.creditCardId, table.occurredOn, table.id),
  check("chk_finance_statement_row_target", sql`
    (${table.bankAccountId} IS NULL) <> (${table.creditCardId} IS NULL)
  `),
  check("chk_finance_statement_row_values", sql`
    BINARY ${table.fingerprint} REGEXP '^[0-9a-f]{64}$'
    AND BINARY ${table.currency} REGEXP '^[A-Z]{3}$'
    AND ${table.amount} <> 0
    AND CHAR_LENGTH(TRIM(${table.description})) BETWEEN 1 AND 500
  `),
]);
