import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { CustomerStatement, type StatementReceivable } from "./customer-statement";

afterEach(cleanup);

const records: readonly StatementReceivable[] = [
  {
    id: "opening", customerId: "argede", description: "Argede eski bakiye", dueOn: "2026-08-01", projectName: "Danışmanlık",
    sourceType: "opening_balance", status: "partial", totalAmount: "1000.1234", collectedAmount: "250.0000", outstandingAmount: "750.1234",
    collections: [
      { id: "collected", amount: "250.0000", collectedOn: "2026-09-01", entryType: "collection", reversed: false, targetAccountName: "Ana banka" },
      { id: "cancelled", amount: "100.0000", collectedOn: "2026-09-01", entryType: "collection", reversed: true, targetAccountName: "Ana banka" },
      { id: "reversal", amount: "100.0000", collectedOn: "2026-09-02", entryType: "reversal", reversed: false, targetAccountName: "Ana banka" },
    ],
  },
  { id: "monthly", customerId: "argede", description: "Argede Eylül hizmeti", dueOn: "2026-10-01", projectName: "Danışmanlık", sourceType: "contract_month", status: "paid", totalAmount: "500.0000", collectedAmount: "500.0000", outstandingAmount: "0.0000", collections: [] },
  { id: "voided", customerId: "argede", description: "İptal edilen alacak", dueOn: "2026-08-01", projectName: null, sourceType: "opening_balance", status: "voided", totalAmount: "9999.0000", collectedAmount: "0.0000", outstandingAmount: "0.0000" },
  { id: "other", customerId: "other", description: "Başka firma alacağı", dueOn: "2026-08-01", projectName: null, sourceType: "opening_balance", status: "open", totalAmount: "2000.0000", collectedAmount: "0.0000", outstandingAmount: "2000.0000" },
];

function total(label: string) {
  return within(screen.getByText(label, { selector: "dt" }).parentElement!).getByRole("definition").textContent;
}

describe("CustomerStatement", () => {
  it("shows the firm's balances, excludes voided money and other firms, and identifies reversals", () => {
    render(<CustomerStatement customerId="argede" customerName="Argede" receivables={records} state="ready" showReceivables />);
    expect(total("Toplam alacak")).toContain("1.500,12");
    expect(total("Net tahsilat")).toContain("750,00");
    expect(total("Kalan alacak / firmanın borcu")).toContain("750,12");
    expect(total("Geçmiş alacak")).toContain("1.000,12");
    expect(total("Geçmiş alacaktan tahsil edilen")).toContain("250,00");
    expect(total("Geçmiş alacaktan kalan")).toContain("750,12");
    expect(screen.queryByText("Başka firma alacağı")).not.toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Firma alacak dökümü" })).queryByText("İptal edilen alacak")).not.toBeInTheDocument();
    const collections = screen.getByRole("table", { name: "Firma tahsilat dökümü" });
    expect(within(collections).getByText("Tahsilat ters kaydı")).toBeInTheDocument();
    expect(within(collections).getByText(/-.*100,00/u)).toBeInTheDocument();
    expect(within(collections).getByText("Tahsilat (ters kaydedildi)")).toBeInTheDocument();
    expect(screen.queryByText("Ana banka")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Finansta aç" })).toHaveAttribute("href", "/finans?customerId=argede");
  });

  it("filters past debts while preserving the full statement and collection history", async () => {
    const user = userEvent.setup();
    render(<CustomerStatement customerId="argede" customerName="Argede" receivables={records} state="ready" showReceivables />);
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak türü" }), "opening_balance");
    expect(screen.queryByText("Argede Eylül hizmeti")).not.toBeInTheDocument();
    expect(total("Toplam alacak")).toContain("1.500,12");
    expect(within(screen.getByRole("table", { name: "Firma tahsilat dökümü" })).getAllByRole("row")).toHaveLength(4);
  });

  it.each(["loading", "error"] as const)("does not show stale amounts or rows when %s", (state) => {
    render(<CustomerStatement customerId="argede" customerName="Argede" receivables={records} state={state} showReceivables />);
    expect(total("Toplam alacak")).toBe("—");
    expect(screen.queryByText("Argede eski bakiye")).not.toBeInTheDocument();
    expect(screen.queryByText("Argede Eylül hizmeti")).not.toBeInTheDocument();
  });
});
