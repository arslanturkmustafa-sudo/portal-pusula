// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { billingMutationSchema, canChangeBillingStatus } from "./customer-billing-validation";
import { sumBillingLines } from "./customer-billing-service";
import { renderCustomerReconciliation } from "./customer-billing-print";
import { billingSummary } from "./customer-billing-summary";
import { renderCustomerCalendar } from "@/features/daily-plan/customer-calendar-template";
const id = "10000000-0000-4000-8000-000000000001";
const expense = { action: "expense", id, customerId: id, description: "Ulaşım", incurredOn: "2026-10-05", netAmount: "100.1234", vatAmount: "20.0247", documentNumber: "" };
describe("customer expenses and reconciliation", () => {
  it("rejects invalid dates, zero and overflowing amounts and unknown fields", () => {
    expect(billingMutationSchema.safeParse(expense).success).toBe(true);
    for (const changes of [{ incurredOn: "2026-02-30" }, { netAmount: "0", vatAmount: "0" }, { netAmount: "999999999999999.9999", vatAmount: "1" }, { customerId: "other" }, { bankAccount: "private" }]) expect(billingMutationSchema.safeParse({ ...expense, ...changes }).success).toBe(false);
  });
  it("requires firm response before approval and invoice number after approval", () => {
    const input = { action: "status", customerId: id, id, version: 1, status: "approved" };
    expect(billingMutationSchema.safeParse(input).success).toBe(false);
    expect(billingMutationSchema.safeParse({ ...input, note: "Email approval" }).success).toBe(true);
    expect(billingMutationSchema.safeParse({ ...input, status: "invoiced", note: "Approved" }).success).toBe(false);
    expect(canChangeBillingStatus("draft", "approved")).toBe(false);
    expect(canChangeBillingStatus("sent", "approved")).toBe(true);
    expect(canChangeBillingStatus("approved", "invoiced")).toBe(true);
    expect(canChangeBillingStatus("invoiced", "cancelled")).toBe(false);
  });
  it("preserves decimal precision and escapes external-facing form text", () => {
    const snapshot = sumBillingLines("Firma <script>x</script>", "2026-10", [{ id, kind: "expense", description: "<img src=x onerror=x>", date: "2026-10-05", documentNumber: "<secret>", netAmount: "100.1234", vatAmount: "20.0247", totalAmount: "120.1481" }], false);
    expect(snapshot.totalAmount).toBe("120.1481");
    const output = renderCustomerReconciliation({ id, snapshot, status: "draft", note: "Internal private response", invoiceNumber: "", version: 1 });
    expect(output).toContain("120,1481"); expect(output).toContain("&lt;img");
    expect(output).not.toContain("<script>"); expect(output).not.toContain("Internal private response"); expect(output).toContain("Bu belge fatura değildir");
    expect(output).toContain("Bu eski form yalnızca");
  });
  it("includes prior balances without duplicating recorded service and makes collections optional", () => {
    const account = { asOfUtc: "2026-10-08T11:00:00.000Z", totalAmount: "15000.0000", collectedAmount: "8000.0000", outstandingAmount: "7000.0000", receivables: [
      { id: "past", description: "Older <balance>", periodMonth: "2026-08", dueOn: "2026-08-05", projectName: null, totalAmount: "10000.0000", collectedAmount: "5000.0000", outstandingAmount: "5000.0000" },
      { id: "current", description: "October service", periodMonth: "2026-10", dueOn: "2026-10-05", projectName: null, totalAmount: "3000.0000", collectedAmount: "1000.0000", outstandingAmount: "2000.0000" },
      { id: "paid", description: "Fully paid earlier service", periodMonth: "2026-07", dueOn: "2026-07-05", projectName: null, totalAmount: "2000.0000", collectedAmount: "2000.0000", outstandingAmount: "0.0000" },
    ] };
    const snapshot = sumBillingLines("Firma", "2026-10", [
      { id: "contract", kind: "service", description: "October service", date: "2026-10-01", documentNumber: "", netAmount: "3000.0000", vatAmount: "0.0000", totalAmount: "3000.0000", receivableId: "current" },
      { id: "expense", kind: "expense", description: "Travel", date: "2026-10-08", documentNumber: "", netAmount: "100.1234", vatAmount: "20.0247", totalAmount: "120.1481" },
    ], true, account);
    expect(billingSummary(snapshot.lines, account)).toEqual({ periodAmount: "3120.1481", unrecordedAmount: "120.1481", reconciliationAmount: "7120.1481" });
    const form = { id, snapshot, status: "draft" as const, note: "", invoiceNumber: "", version: 1 };
    const hidden = renderCustomerReconciliation(form);
    expect(hidden).toContain("Older &lt;balance&gt;");
    expect(hidden).toContain("7.120,1481");
    expect(hidden).not.toContain("Fully paid earlier service");
    expect(hidden).not.toContain("<th>Tahsilat (TL)</th>");
    const shown = renderCustomerReconciliation({ ...form, snapshot: { ...snapshot, includeCollections: true } });
    expect(shown).toContain("<th>Tahsilat (TL)</th>");
    expect(shown).toContain("Fully paid earlier service");
    expect(shown).toContain("7.120,1481");
    expect(billingSummary([], account).reconciliationAmount).toBe("7000.0000");
    expect(billingSummary([{ ...snapshot.lines[0], receivableId: undefined }], account).reconciliationAmount).toBe("10000.0000");
  });
  it("fits the seven visits in the supplied monthly reference and preserves crowded visits", () => {
    const input = { customerName: "Zevahir Home", range: { startDate: "2026-10-01", endDate: "2026-10-31" }, view: "month" as const, visits: [1, 6, 9, 13, 20, 23, 27].map((day) => ({ id: String(day), date: `2026-10-${String(day).padStart(2, "0")}`, location: null, status: "Planlandı" })) };
    const output = renderCustomerCalendar(input);
    expect(output.match(/data-visit-id=/gu)).toHaveLength(7);
    expect(output).not.toContain("Ayrıntılı liste");
    const crowded = renderCustomerCalendar({ ...input, visits: [...input.visits, { ...input.visits[0], id: "extra", date: "2026-10-28" }] });
    expect(crowded.match(/data-detail-visit-id=/gu)).toHaveLength(8);
  });
});
