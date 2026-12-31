import { z } from "zod";
import { openingBalanceMoneySnapshot } from "./money";

export const billingId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
export const billingMonth = z.string().regex(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/u);
const money = z.string().regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/u);
const date = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/u).refine((value) => {
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
export const billingQuerySchema = z.object({ customerId: billingId, month: billingMonth }).strict();
export const billingMutationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("expense"), customerId: billingId, id: billingId, description: z.string().trim().min(1).max(191), incurredOn: date, netAmount: money, vatAmount: money, documentNumber: z.string().trim().max(64).default("") }).strict().superRefine((value, ctx) => {
    try { if (Number(openingBalanceMoneySnapshot(value.netAmount, value.vatAmount).totalAmount) <= 0) throw new Error(); }
    catch { ctx.addIssue({ code: "custom", path: ["netAmount"], message: "Geçerli ve sıfırdan büyük bir toplam girin." }); }
  }),
  z.object({ action: z.literal("void_expense"), customerId: billingId, id: billingId, version: z.number().int().positive(), note: z.string().trim().min(1).max(1000) }).strict(),
  z.object({ action: z.literal("reconcile"), customerId: billingId, id: billingId, month: billingMonth, includeService: z.boolean(), includeCollections: z.boolean().default(false) }).strict(),
  z.object({ action: z.literal("status"), customerId: billingId, id: billingId, version: z.number().int().positive(), status: z.enum(["sent", "approved", "rejected", "invoiced", "cancelled"]), note: z.string().trim().max(1000).default(""), invoiceNumber: z.string().trim().max(64).default("") }).strict().superRefine((value, ctx) => {
    if (["approved", "rejected", "cancelled"].includes(value.status) && !value.note) ctx.addIssue({ code: "custom", path: ["note"], message: "Firma yanıtı veya gerekçe girin." });
    if (value.status === "invoiced" && !value.invoiceNumber) ctx.addIssue({ code: "custom", path: ["invoiceNumber"], message: "Fatura numarası girin." });
  }),
]);

export type BillingStatus = "draft" | "sent" | "approved" | "rejected" | "invoiced" | "cancelled";
export function canChangeBillingStatus(from: BillingStatus, to: BillingStatus): boolean {
  return ({ draft: ["sent", "cancelled"], sent: ["approved", "rejected", "cancelled"], approved: ["invoiced", "cancelled"], rejected: [], invoiced: [], cancelled: [] } as Record<BillingStatus, readonly BillingStatus[]>)[from].includes(to);
}
export type BillingLine = Readonly<{ id: string; kind: "service" | "expense"; description: string; date: string; documentNumber: string; netAmount: string; vatAmount: string; totalAmount: string; receivableId?: string }>;
export type BillingAccountLine = Readonly<{ id: string; description: string; periodMonth: string | null; dueOn: string; projectName: string | null; totalAmount: string; collectedAmount: string; outstandingAmount: string }>;
export type BillingAccountSnapshot = Readonly<{ asOfUtc: string; receivables: readonly BillingAccountLine[]; totalAmount: string; collectedAmount: string; outstandingAmount: string }>;
// Optional for immutable forms created before account balances were included.
export type BillingSnapshot = Readonly<{ customerName: string; month: string; includeService: boolean; includeCollections?: boolean; lines: readonly BillingLine[]; netAmount: string; vatAmount: string; totalAmount: string; account?: BillingAccountSnapshot }>;
export type BillableExpense = BillingLine & Readonly<{ status: "active" | "voided"; version: number; assigned: boolean }>;
export type BillingReconciliation = Readonly<{ id: string; status: BillingStatus; version: number; note: string; invoiceNumber: string; snapshot: BillingSnapshot }>;
export type CustomerBillingData = Readonly<{ expenses: readonly BillableExpense[]; reconciliations: readonly BillingReconciliation[]; preview: BillingSnapshot; canWrite: boolean; canReadCalendar: boolean }>;
