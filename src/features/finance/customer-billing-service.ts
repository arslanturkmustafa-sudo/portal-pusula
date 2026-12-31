import "server-only";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import Decimal from "decimal.js";
import { z } from "zod";
import { appendAuditEvent } from "@/platform/audit/repository";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { billingMutationSchema, canChangeBillingStatus, type BillableExpense, type BillingAccountSnapshot, type BillingLine, type BillingReconciliation, type BillingSnapshot, type BillingStatus } from "./customer-billing-validation";
import { contractMoneySnapshot, openingBalanceMoneySnapshot, proratedContractFee, remainingAmount } from "./money";
import { listReceivableRecords } from "./repository";
import { monthBounds } from "./period";

export class CustomerBillingError extends Error {
  constructor(public readonly code: "not_found" | "conflict" | "empty" | "too_many") { super(code); }
}
type ReconciliationRow = RowDataPacket & { id: string; status: BillingStatus; version: number; response_note: string; invoice_number: string; snapshot: string | BillingSnapshot };
function reconciliation(row: ReconciliationRow): BillingReconciliation {
  return { id: row.id, status: row.status, version: row.version, note: row.response_note, invoiceNumber: row.invoice_number, snapshot: typeof row.snapshot === "string" ? JSON.parse(row.snapshot) as BillingSnapshot : row.snapshot };
}
export function sumBillingLines(customerName: string, month: string, lines: readonly BillingLine[], includeService: boolean, account?: BillingAccountSnapshot): BillingSnapshot {
  const sum = (key: "netAmount" | "vatAmount" | "totalAmount") => lines.reduce((total, line) => total.plus(line[key]), new Decimal(0)).toFixed(4);
  const netAmount = sum("netAmount"), vatAmount = sum("vatAmount");
  openingBalanceMoneySnapshot(netAmount, vatAmount);
  return { customerName, month, lines, includeService, netAmount, vatAmount, totalAmount: sum("totalAmount"), ...(account ? { account } : {}) };
}
async function readBilling(connection: PoolConnection, customerId: string, month: string, locked = false) {
  const [customers] = await connection.execute<(RowDataPacket & { display_name: string })[]>(`SELECT display_name FROM customer WHERE id = ?${locked ? " FOR UPDATE" : ""}`, [customerId]);
  if (!customers[0]) throw new CustomerBillingError("not_found");
  const bounds = monthBounds(month);
  const { receivables } = await listReceivableRecords(connection, bounds.monthStart, bounds.nextMonthStart, undefined, customerId);
  const activeReceivables = receivables.filter((row) => row.recordState === "active");
  if (activeReceivables.length > 1000) throw new CustomerBillingError("too_many");
  const accountLines = activeReceivables.map(({ id, description, periodMonth, dueOn, projectName, totalAmount, collectedAmount }) => ({ id, description, periodMonth, dueOn, projectName, totalAmount, collectedAmount, outstandingAmount: remainingAmount(totalAmount, collectedAmount) }));
  const accountSum = (key: "totalAmount" | "collectedAmount" | "outstandingAmount") => accountLines.reduce((total, line) => total.plus(line[key]), new Decimal(0)).toFixed(4);
  const account: BillingAccountSnapshot = { asOfUtc: new Date().toISOString(), receivables: accountLines, totalAmount: accountSum("totalAmount"), collectedAmount: accountSum("collectedAmount"), outstandingAmount: accountSum("outstandingAmount") };
  const [records] = await connection.execute<ReconciliationRow[]>("SELECT id, status, version, response_note, invoice_number, snapshot FROM customer_reconciliation WHERE customer_id = ? ORDER BY created_at_utc DESC LIMIT 1001", [customerId]);
  if (records.length > 1000) throw new CustomerBillingError("too_many");
  const allForms = records.map(reconciliation);
  const assigned = new Set(allForms.filter((form) => !["cancelled", "rejected"].includes(form.status)).flatMap((form) => form.snapshot.lines.filter((line) => line.kind === "expense").map((line) => line.id)));
  const [costs] = await connection.execute<(RowDataPacket & { id: string; description: string; incurred_on: string; document_number: string; net_amount: string; vat_amount: string; status: "active" | "voided"; version: number })[]>("SELECT id, description, DATE_FORMAT(incurred_on, '%Y-%m-%d') AS incurred_on, document_number, net_amount, vat_amount, status, version FROM customer_billable_expense WHERE customer_id = ? AND incurred_on >= ? AND incurred_on < ? ORDER BY incurred_on, id LIMIT 501", [customerId, bounds.monthStart, bounds.nextMonthStart]);
  if (costs.length > 500) throw new CustomerBillingError("too_many");
  const expenses: BillableExpense[] = costs.map((row) => ({ id: row.id, kind: "expense", description: row.description, date: row.incurred_on, documentNumber: row.document_number, ...openingBalanceMoneySnapshot(row.net_amount, row.vat_amount), status: row.status, version: row.version, assigned: assigned.has(row.id) }));
  const [contracts] = await connection.execute<(RowDataPacket & { id: string; monthly_fee_amount: string; vat_mode: "exempt" | "exclusive" | "inclusive"; vat_rate: string; starts_on: string; ends_on: string; project_name: string | null })[]>("SELECT c.id, c.monthly_fee_amount, c.vat_mode, c.vat_rate, DATE_FORMAT(c.starts_on, '%Y-%m-%d') AS starts_on, DATE_FORMAT(c.ends_on, '%Y-%m-%d') AS ends_on, p.display_name AS project_name FROM consulting_contract c LEFT JOIN project p ON p.id = c.project_id WHERE c.customer_id = ? AND c.status IN ('active', 'closed') AND c.archived_at_utc IS NULL AND c.starts_on < ? AND c.ends_on >= ? ORDER BY c.id", [customerId, bounds.nextMonthStart, bounds.monthStart]);
  const service: BillingLine[] = contracts.map((row) => {
    const recorded = activeReceivables.find((item) => item.sourceType === "contract_month" && item.contractId === row.id && item.periodMonth === month);
    // The booked receivable preserves the agreed amount even if the contract is later edited.
    const amounts = recorded ? { netAmount: recorded.netAmount, vatAmount: recorded.vatAmount, totalAmount: recorded.totalAmount, receivableId: recorded.id } : contractMoneySnapshot(proratedContractFee(row.monthly_fee_amount, month, row.starts_on, row.ends_on), row.vat_mode, row.vat_rate);
    return { id: row.id, kind: "service", date: bounds.monthStart, documentNumber: "", description: `${month} danışmanlık hizmeti${row.project_name ? ` · ${row.project_name}` : ""}`, ...amounts };
  });
  return { expenses, reconciliations: allForms.filter((form) => form.snapshot.month === month), preview: sumBillingLines(customers[0].display_name, month, [...service, ...expenses.filter((item) => item.status === "active" && !item.assigned).map(({ id, kind, description, date, documentNumber, netAmount, vatAmount, totalAmount }) => ({ id, kind, description, date, documentNumber, netAmount, vatAmount, totalAmount }))], true, account) };
}
export async function listCustomerBilling(pool: Pool, customerId: string, month: string) {
  return withUtcConsistentRead(pool, (connection) => readBilling(connection, customerId, month));
}
export async function getCustomerReconciliation(pool: Pool, customerId: string, id: string) {
  return withUtcConsistentRead(pool, async (connection) => {
    const [rows] = await connection.execute<ReconciliationRow[]>("SELECT id, status, version, response_note, invoice_number, snapshot FROM customer_reconciliation WHERE id = ? AND customer_id = ?", [id, customerId]);
    if (!rows[0]) throw new CustomerBillingError("not_found");
    return reconciliation(rows[0]);
  });
}
export async function mutateCustomerBilling(pool: Pool, raw: z.infer<typeof billingMutationSchema>, actorId: string | undefined, correlationId: string) {
  const input = billingMutationSchema.parse(raw);
  return withUtcTransaction(pool, async (connection) => {
    // Serialize changes per firm: duplicate periods and already reserved expenses cannot race.
    const [customers] = await connection.execute<RowDataPacket[]>("SELECT id FROM customer WHERE id = ? FOR UPDATE", [input.customerId]);
    if (!customers.length) throw new CustomerBillingError("not_found");
    let after: unknown;
    if (input.action === "expense") {
      const amounts = openingBalanceMoneySnapshot(input.netAmount, input.vatAmount);
      const [existing] = await connection.execute<RowDataPacket[]>("SELECT customer_id, description, DATE_FORMAT(incurred_on, '%Y-%m-%d') AS date, document_number, net_amount, vat_amount FROM customer_billable_expense WHERE id = ?", [input.id]);
      if (existing[0]) {
        const row = existing[0];
        if (row.customer_id !== input.customerId || row.description !== input.description || row.date !== input.incurredOn || row.document_number !== input.documentNumber || row.net_amount !== amounts.netAmount || row.vat_amount !== amounts.vatAmount) throw new CustomerBillingError("conflict");
        return;
      }
      await connection.execute("INSERT INTO customer_billable_expense (id, customer_id, description, incurred_on, document_number, net_amount, vat_amount) VALUES (?, ?, ?, ?, ?, ?, ?)", [input.id, input.customerId, input.description, input.incurredOn, input.documentNumber, amounts.netAmount, amounts.vatAmount]);
      after = { ...input, ...amounts };
    } else if (input.action === "reconcile") {
      const [existing] = await connection.execute<ReconciliationRow[]>("SELECT id, status, version, response_note, invoice_number, snapshot, customer_id FROM customer_reconciliation WHERE id = ?", [input.id]);
      if (existing[0]) {
        const form = reconciliation(existing[0]);
        if (existing[0].customer_id !== input.customerId || form.snapshot.month !== input.month || form.snapshot.includeService !== input.includeService || (form.snapshot.includeCollections ?? false) !== input.includeCollections) throw new CustomerBillingError("conflict");
        return;
      }
      const data = await readBilling(connection, input.customerId, input.month);
      if (data.reconciliations.some((form) => !["cancelled", "rejected"].includes(form.status))) throw new CustomerBillingError("conflict");
      const lines = data.preview.lines.filter((line) => input.includeService || line.kind === "expense");
      if (!lines.length && !data.preview.account?.receivables.length) throw new CustomerBillingError("empty");
      const snapshot = { ...sumBillingLines(data.preview.customerName, input.month, lines, input.includeService, data.preview.account), includeCollections: input.includeCollections };
      await connection.execute("INSERT INTO customer_reconciliation (id, customer_id, period_month, snapshot) VALUES (?, ?, ?, ?)", [input.id, input.customerId, `${input.month}-01`, JSON.stringify(snapshot)]);
      after = snapshot;
    } else if (input.action === "void_expense") {
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT DATE_FORMAT(incurred_on, '%Y-%m') AS month FROM customer_billable_expense WHERE id = ? AND customer_id = ?", [input.id, input.customerId]);
      if (!rows[0]) throw new CustomerBillingError("not_found");
      const data = await readBilling(connection, input.customerId, rows[0].month as string);
      if (data.expenses.find((row) => row.id === input.id)?.assigned) throw new CustomerBillingError("conflict");
      const [result] = await connection.execute<ResultSetHeader>("UPDATE customer_billable_expense SET status = 'voided', void_reason = ?, version = version + 1, updated_at_utc = CURRENT_TIMESTAMP(6) WHERE id = ? AND customer_id = ? AND version = ? AND status = 'active'", [input.note, input.id, input.customerId, input.version]);
      if (result.affectedRows !== 1) throw new CustomerBillingError("conflict");
      after = input;
    } else {
      const [rows] = await connection.execute<ReconciliationRow[]>("SELECT id, status, version, response_note, invoice_number, snapshot FROM customer_reconciliation WHERE id = ? AND customer_id = ?", [input.id, input.customerId]);
      if (!rows[0]) throw new CustomerBillingError("not_found");
      if (rows[0].version !== input.version || !canChangeBillingStatus(rows[0].status, input.status)) throw new CustomerBillingError("conflict");
      const [result] = await connection.execute<ResultSetHeader>("UPDATE customer_reconciliation SET status = ?, response_note = ?, invoice_number = ?, version = version + 1, updated_at_utc = CURRENT_TIMESTAMP(6) WHERE id = ? AND customer_id = ? AND version = ?", [input.status, input.note || rows[0].response_note, input.invoiceNumber || rows[0].invoice_number, input.id, input.customerId, input.version]);
      if (result.affectedRows !== 1) throw new CustomerBillingError("conflict");
      after = input;
    }
    await appendAuditEvent(connection, { actorType: actorId ? "user" : "system", actorId, action: `customer_billing.${input.action}`, entityType: input.action.includes("expense") ? "customer_billable_expense" : "customer_reconciliation", entityId: input.id, correlationId, occurredAtUtc: toUtcDateTime6(new Date()), afterSummary: after });
  });
}
