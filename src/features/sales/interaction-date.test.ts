import { describe, expect, it } from "vitest";
import { salesDataFixture } from "../../../tests/fixtures/sales";
import { salesInteractionDate, salesLastContactDate } from "./interaction-date";

describe("imported communication dates", () => {
  it("shows the supplied day without inventing a clock time and ignores control notes for last contact", () => {
    const data = salesDataFixture();
    const sent = { ...data.interactions[0], occurredAtUtc: null, direction: "outbound" as const,
      documentRef: "Excel: OptiPusula_Musteri_Takibi.xlsx | ID: 1 | Tarih (gün): 2026-10-12 | Takip!B14" };
    const control = { ...sent, direction: "note" as const,
      documentRef: "Excel: OptiPusula_Musteri_Takibi.xlsx | ID: 1 | Tarih (gün): 2026-10-15 | Takip!B14" };
    expect(salesInteractionDate(sent)).toBe("12 Eki 2026");
    expect(salesLastContactDate(sent.customerId, null, [sent, control])).toBe("12 Eki 2026");
    expect(salesLastContactDate(sent.customerId, "2026-10-16T10:00:00Z", [sent, control])).toContain("16 Eki 2026");
  });
  it("keeps absent or invalid calendar dates unknown", () => {
    const sent = { ...salesDataFixture().interactions[0], occurredAtUtc: null, documentRef: "" };
    expect(salesInteractionDate(sent)).toBe("Tarih bilinmiyor");
    sent.documentRef = "Excel: OptiPusula_Musteri_Takibi.xlsx | ID: 1 | Tarih (gün): 2026-02-31 | Takip!B14";
    expect(salesInteractionDate(sent)).toBe("Tarih bilinmiyor");
  });
});
