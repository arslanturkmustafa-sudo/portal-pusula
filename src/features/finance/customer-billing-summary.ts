import Decimal from "decimal.js";
import type { BillingAccountSnapshot, BillingLine } from "./customer-billing-validation";

export function billingSummary(lines: readonly BillingLine[], account?: BillingAccountSnapshot) {
  const registeredIds = new Set(account?.receivables.map((row) => row.id));
  const periodAmount = lines.reduce((sum, line) => sum.plus(line.totalAmount), new Decimal(0)).toFixed(4);
  const unrecordedAmount = lines.reduce((sum, line) => line.receivableId && registeredIds.has(line.receivableId) ? sum : sum.plus(line.totalAmount), new Decimal(0)).toFixed(4);
  return { periodAmount, unrecordedAmount, reconciliationAmount: new Decimal(account?.outstandingAmount ?? 0).plus(unrecordedAmount).toFixed(4) };
}
