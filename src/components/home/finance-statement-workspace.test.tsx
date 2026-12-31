import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FinanceStatementWorkspace } from "@/components/home/finance-statement-workspace";
import type { StatementImportRow } from "@/features/finance/statement-import-types";

const targetId = "52da8b20-c369-4abf-a941-4dbde5ceb7ae";

function statementFile() {
  const text = [
    "Tarih;Açıklama;Tutar;Dosyaya özel sütun",
    "01.12.2026;Ofis harcaması;123,45;AKTARMA-DIŞI",
    "01.12.2026;Ofis harcaması;123,45;AKTARMA-DIŞI",
  ].join("\n");
  const file = new File([text], "özel-ekstre.csv", { type: "text/csv" });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => new TextEncoder().encode(text).buffer,
  });
  return file;
}

afterEach(() => vi.unstubAllGlobals());

describe("FinanceStatementWorkspace", () => {
  it("previews locally, asks for the card direction and submits only selected normalized rows", async () => {
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/finance/cards") {
        return Response.json({ cards: [{ displayName: "Şirket kartı", bankName: "Enpara", id: targetId, status: "active" }] });
      }
      if (init?.method === "POST") return Response.json({ importedCount: 1, duplicateCount: 0 });
      return Response.json({ rows: [], nextCursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<FinanceStatementWorkspace bankAccess={null} cardAccess={{ canWrite: true }} />);
    await screen.findByRole("option", { name: /Şirket kartı/ });
    fireEvent.change(screen.getByRole("combobox", { name: "Kredi kartı" }), { target: { value: targetId } });
    fireEvent.change(screen.getByLabelText("Ekstre dosyası"), { target: { files: [statementFile()] } });
    await screen.findByRole("option", { name: "Artı tutar harcama" });
    expect(screen.queryByRole("region", { name: "Önizleme tablosu" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);

    fireEvent.change(screen.getByRole("combobox", { name: "Tutarların yönü" }), { target: { value: "reverse" } });
    const table = await screen.findByRole("region", { name: "Önizleme tablosu" });
    expect(within(table).getAllByText("−123,45 TRY")).toHaveLength(2);
    fireEvent.click(within(table).getByRole("checkbox", { name: "Satır 2 seçimi" }));
    fireEvent.click(screen.getByRole("button", { name: "1 hareketi kaydet" }));
    await screen.findByText("1 hareket kaydedildi.");

    const submitted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    const body = String(submitted?.[1]?.body);
    expect(submitted?.[0]).toBe("/api/finance/statement-imports");
    expect(JSON.parse(body)).toMatchObject({
      targetId,
      targetType: "card",
      rows: [{ occurredOn: "2026-12-01", description: "Ofis harcaması", amount: "-123.4500", currency: "TRY", occurrence: 2 } satisfies StatementImportRow],
    });
    expect(body).not.toContain("AKTARMA-DIŞI");
    expect(body).not.toContain("özel-ekstre.csv");
  });

  it("shows only the authorized target type and never offers upload for inactive accounts", async () => {
    const fetchMock = vi.fn(async (path: string) => path === "/api/finance/accounts"
      ? Response.json({ accounts: [
        { accountType: "bank", displayName: "Eski hesap", id: targetId, status: "inactive" },
        { accountType: "cash", displayName: "Kasa", id: "other", status: "active" },
      ] })
      : Response.json({ rows: [], nextCursor: null }));
    vi.stubGlobal("fetch", fetchMock);

    render(<FinanceStatementWorkspace bankAccess={{ canWrite: true }} cardAccess={null} />);
    await screen.findByRole("option", { name: /Eski hesap/ });
    expect(screen.queryByRole("option", { name: "Kasa" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Banka hesabı" }), { target: { value: targetId } });
    await screen.findByText("Seçili hesap veya kart için henüz ekstre hareketi yok.");
    expect(screen.queryByLabelText("Ekstre dosyası")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/finance/cards")).toBe(false);
  });
});
