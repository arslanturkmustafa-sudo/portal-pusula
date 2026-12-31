import { expect, it } from "vitest";
import { salesDataFixture } from "../../../tests/fixtures/sales";
import { presentImportedSalesData } from "./import-presentation";
import { salesInteractionDate, salesLastContactDate } from "./interaction-date";

it("omits Excel research metadata while preserving operational history, addresses and day precision", () => {
  const data = salesDataFixture();
  data.firms[0].shortCode = "OPTI_ADAY_001";
  data.firms[0].source = "Excel: tracker.xlsx | SHA-256: internal";
  data.contacts[0].source = "Adresin tahmin dayanağı";
  data.opportunities[0].note = "Teslim edildi.\nAdres dayanağı: türetilmiş adres\nKaynaklar:\nhttps://example.test";
  data.interactions[0] = { ...data.interactions[0], direction: "outbound", occurredAtUtc: null,
    documentRef: "Excel: OptiPusula_Musteri_Takibi.xlsx | ID: 1 | Tarih (gün): 2026-10-12 | Takip!B14",
    summary: "Yanıt bekleniyor.\nAdres dayanağı: araştırma\nKaynaklar:\nhttps://example.test" };
  const result = presentImportedSalesData(data);
  expect(result.firms[0].source).toBe("");
  expect(result.contacts[0].source).toBe("");
  expect(result.contacts[0].email).toBe(data.contacts[0].email);
  expect(result.opportunities[0].note).toBe("Teslim edildi.");
  expect(result.interactions[0].summary).toBe("Yanıt bekleniyor.");
  expect(result.interactions[0].occurredAtUtc).toBeNull();
  expect(salesInteractionDate(result.interactions[0])).toBe("12 Eki 2026");
  expect(salesLastContactDate(result.firms[0].customerId, null, result.interactions)).toBe("12 Eki 2026");
  expect(data.interactions[0].summary).toContain("Adres dayanağı:");
  data.firms[0].shortCode = "MANUAL";
  expect(presentImportedSalesData(data).interactions[0]).toBe(data.interactions[0]);
});
