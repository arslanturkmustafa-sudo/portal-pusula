import { char, foreignKey, json, mysqlTable } from "drizzle-orm/mysql-core";
import { userAccount } from "./user-account";

// Missing rows preserve existing grants; new members explicitly receive [].
export const userCustomerAccess = mysqlTable("user_customer_access", {
  userAccountId: char("user_account_id", { length: 36 }).primaryKey(),
  customerIds: json("customer_ids").$type<string[]>().notNull(),
}, (table) => [
  foreignKey({ name: "fk_user_customer_access_account", columns: [table.userAccountId], foreignColumns: [userAccount.id] })
    .onDelete("restrict").onUpdate("restrict"),
]);
