import { describe, expect, it } from "vitest";

import { readStatementPdf, tableFromPdfText, type PdfStatementText } from "./statement-pdf";

function part(text: string, left: number, right: number, baseline: number): PdfStatementText {
  return { text, left, right, baseline };
}

const header = [
  part("İşlem ", 20, 40, 600),
  part("Tarihi", 40, 64, 600),
  part("Açıklama", 100, 145, 600),
  part("Tutar", 335, 355, 600),
  part("Bakiye", 440, 470, 600),
  part("(TL)", 335, 350, 590),
];

describe("PDF statement text", () => {
  it("combines compatible pages and uses the right edge of right-aligned amounts", () => {
    const first = [
      part("05.11.2026", 20, 58, 570),
      part("Havale", 100, 127, 569),
      part("1.234,56", 302, 343, 570),
      part("5.234,56", 404, 451, 570),
    ];
    const second = [
      part("06.11.2026", 20, 58, 570),
      part("İade", 100, 118, 570),
      part("-123,45", 303, 342, 570),
      part("5.111,11", 402, 451, 570),
    ];
    expect(tableFromPdfText([
      [...header, ...first],
      [...second.toReversed(), ...header, part("Genel Toplam", 100, 151, 550), part("5.111,11", 327, 363, 550)],
    ])).toEqual({
      name: "PDF Ekstresi",
      rows: [
        ["İşlem Tarihi", "Açıklama", "Tutar (TL)", "Bakiye"],
        ["05.11.2026", "Havale", "1.234,56", "5.234,56"],
        ["06.11.2026", "İade", "-123,45", "5.111,11"],
      ],
    });
  });

  it("rejects transaction-like continuation pages when their columns cannot be established", () => {
    const continued = [
      part("06.11.2026", 20, 58, 570),
      part("İade", 100, 118, 570),
      part("-123,45", 303, 342, 570),
    ];
    expect(() => tableFromPdfText([[...header, ...continued], continued])).toThrow(/güvenle okunamadı/u);
  });

  it("rejects a scanned page and a file without a PDF signature", async () => {
    expect(() => tableFromPdfText([[]])).toThrow(/seçilebilir metin yok/u);
    const notPdf = new TextEncoder().encode("tarih,tutar").buffer;
    await expect(readStatementPdf(notPdf)).rejects.toThrow(/Geçerli bir PDF/u);
  });
});
