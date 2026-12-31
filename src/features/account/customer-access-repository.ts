import { managedCustomerIdsSchema } from "./user-management-validation";
import "server-only";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import type { CustomerScope } from "@/platform/auth/customer-access";

const customerIdsSchema = managedCustomerIdsSchema.unwrap();

export async function readUserCustomerScope(connection: PoolConnection, accountId: string): Promise<CustomerScope> {
  const [rows] = await connection.execute<(RowDataPacket & { customer_ids: unknown })[]>(
    "SELECT customer_ids FROM user_customer_access WHERE user_account_id = ?", [accountId],
  );
  if (!rows[0]) return null;
  const value = rows[0].customer_ids;
  return customerIdsSchema.parse(typeof value === "string" ? JSON.parse(value) : value);
}

export async function replaceUserCustomerScope(connection: PoolConnection, accountId: string, scope: CustomerScope): Promise<void> {
  if (scope === null) {
    await connection.execute("DELETE FROM user_customer_access WHERE user_account_id = ?", [accountId]);
    return;
  }
  const ids = customerIdsSchema.parse(scope);
  if (ids.length) {
    const [rows] = await connection.execute<(RowDataPacket & { id: string })[]>(
      `SELECT id FROM customer WHERE id IN (${ids.map(() => "?").join(",")}) FOR UPDATE`, ids,
    );
    if (rows.length !== ids.length) throw new z.ZodError([{ code: "custom", path: ["customerIds"], message: "Seçilen firma bulunamadı." }]);
  }
  await connection.execute(
    "INSERT INTO user_customer_access (user_account_id, customer_ids) VALUES (?, ?) ON DUPLICATE KEY UPDATE customer_ids = VALUES(customer_ids)",
    [accountId, JSON.stringify(ids)],
  );
}
