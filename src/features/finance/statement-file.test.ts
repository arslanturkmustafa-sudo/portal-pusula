// @vitest-environment node

import { describe, expect, it } from "vitest";

import { parseStatementRows, readStatementFile, suggestStatementColumns, type StatementTable } from "./statement-file";

describe("statement file preview", () => {
  it("detects Turkish CSV columns after a preamble and reads quoted multiline descriptions", async () => {
    const file = new File([
      [
        "Hesap ekstresi",
        "İşlem Tarihi;Açıklama;Tutar;Para Birimi;Referans No",
        '31.10.2026 12:10:48;"Market; Şube ""A""',
        'İstanbul";"-1.234,56";TL;000654',
        '01.11.2026;"Yurt dışı tahsilatı";"EUR 25,90";EUR;000655',
      ].join("\r\n"),
    ], "ekstre.csv");
    const [table] = await readStatementFile(file);
    const mapping = suggestStatementColumns(table);
    expect(mapping).toMatchObject({ headerRow: 1, date: 0, description: 1, amount: 2, currency: 3, reference: 4 });
    expect(parseStatementRows(table, mapping, { defaultCurrency: "TRY" })).toEqual({
      rows: [
        { line: 3, occurredOn: "2026-10-31", description: 'Market; Şube "A" İstanbul', amount: "-1234.5600", currency: "TRY", reference: "000654" },
        { line: 4, occurredOn: "2026-11-01", description: "Yurt dışı tahsilatı", amount: "25.9000", currency: "EUR", reference: "000655" },
      ],
      issues: [],
    });
  });

  it("reads Windows Turkish text and separate debit and credit cells", async () => {
    const turkishBytes: Record<string, number> = { "ı": 0xfd, "İ": 0xdd, "ş": 0xfe };
    const encoded = Uint8Array.from(
      [..."Tarih;Açıklama;Borç;Alacak\n02/11/2026;İşlem;20,19;\n03/11/2026;İade;;10,00"].map(
        (character) => turkishBytes[character] ?? character.charCodeAt(0),
      ),
    );
    const [table] = await readStatementFile(new File([encoded], "ekstre.csv"));
    const mapping = suggestStatementColumns(table);
    expect(parseStatementRows(table, mapping, { defaultCurrency: "TRY", reverseSign: true }).rows)
      .toMatchObject([{ description: "İşlem", amount: "20.1900" }, { description: "İade", amount: "-10.0000" }]);
  });

  it("does not infer ambiguous amounts, invalid dates or conflicting directions", () => {
    const table: StatementTable = {
      name: "Ekstre",
      rows: [
        ["İşlem Tarihi", "Açıklama", "Tutar (EUR)", "B/A"],
        ["02/11/2026", "Alışveriş", "1.234", "Borç"],
        ["31/11/2026", "Geçersiz tarih", "25,00", "Borç"],
        ["02/11/2026", "Çelişen yön", "-11.00", "Alacak"],
      ],
    };
    const mapping = suggestStatementColumns(table);
    const auto = parseStatementRows(table, mapping, { defaultCurrency: "TRY" });
    expect(auto.rows).toEqual([]);
    expect(auto.issues.map((issue) => issue.line)).toEqual([2, 3, 4]);
    const turkish = parseStatementRows(table, mapping, { defaultCurrency: "TRY", numberFormat: "tr" });
    expect(turkish.rows).toMatchObject([{ amount: "-1234.0000", currency: "EUR" }]);
  });

  it("requires an explicit foreign currency when the header does not name it", () => {
    const table: StatementTable = {
      name: "Ekstre",
      rows: [["Tarih", "Açıklama", "Döviz Tutarı"], ["02/11/2026", "Alışveriş", "10,25"]],
    };
    const mapping = suggestStatementColumns(table);
    expect(parseStatementRows(table, mapping, { defaultCurrency: "TRY" }).rows).toEqual([]);
    expect(parseStatementRows(table, mapping, { defaultCurrency: "USD" }).rows)
      .toMatchObject([{ amount: "10.2500", currency: "USD" }]);
  });

  it("uses absolute column values with one active side and preserves exact XLSX numbers", () => {
    const table: StatementTable = {
      name: "Sheet",
      rows: [
        ["Tarih", "Açıklama", "Çıkış", "Giriş"],
        [new Date("2026-11-30T00:00:00Z"), "Ödeme", { decimal: "88259496234518.57" }, null],
        ["2026-11-30", "İki taraf da dolu", "15,00", "20,00"],
      ],
    };
    expect(parseStatementRows(table, suggestStatementColumns(table), { defaultCurrency: "TRY", numberFormat: "tr" }))
      .toMatchObject({
        rows: [{ occurredOn: "2026-11-30", amount: "-88259496234518.5700" }],
        issues: [{ line: 3 }],
      });
  });

  it("rejects unsupported extensions and damaged CSV quoting", async () => {
    await expect(readStatementFile(new File(["hello"], "ekstre.xls"))).rejects.toThrow("CSV, XLSX veya PDF");
    await expect(readStatementFile(new File(['Tarih;Açıklama;Tutar\n11.12.2026;"Açık tırnak;12'], "ekstre.csv")))
      .rejects.toThrow();
  });
});
