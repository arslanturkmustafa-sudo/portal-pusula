// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { canReadSales, salesCapabilities } from "./access";
import { salesMutationSchema, offerContentSchema, missingOfferFields } from "./validation";
import { blankOfferContent, communicationLabels } from "./model";
import { buildSalesOfferDocx, renderSalesOffer, offerPriceLines } from "./documents";
import { offerPriceGroups } from "./document-data";
import { salesScope } from "./repository";
import { salesOfferFixture as snapshot, salesFixtureIds as ids } from "../../../tests/fixtures/sales";
// @ts-expect-error Migration artifact builder is intentionally plain ESM.
import { analyzeMigrationStatement } from "../../../scripts/build-phpmyadmin-migration-bundle.mjs";

describe("sales permissions and historical data", () => {
  it("requires explicit contact access and keeps offers and writes closed for scoped accounts", () => {
    expect(canReadSales({ role: "member", permissions: ["customers.read"] })).toBe(false);
    const limited = { role: "member" as const, permissions: ["customers.read", "customers.contact.read", "customers.write", "contracts.billing.read", "contracts.billing.write"] as const, projectIds: [ids.project], customerIds: [ids.firm] };
    expect(canReadSales(limited)).toBe(true);
    expect(salesCapabilities(limited)).toEqual({ canWrite: false, canPlan: false, canReadOffers: false, canWriteOffers: false, canAssign: false });
    const scope = salesScope(limited, "i.customer_id", "i.project_id");
    expect(scope.sql).toBe("i.customer_id IN (?) AND i.project_id IN (?)"); expect(scope.values).toEqual([ids.firm, ids.project]);
  });
  it("does not infer a historical date, delivery or reading from an outbound record", () => {
    const result = salesMutationSchema.parse({ action: "interaction", customerId: ids.firm, projectId: ids.project, channel: "email", direction: "outbound", address: "test@example.com", contactName: "Test", subject: "Test", summary: "", documentRef: "", status: "unknown" });
    expect(result).toMatchObject({ occurredAtUtc: null, status: "unknown", parentId: null });
    expect(communicationLabels.delivered).toBe("sunucuya ulaştı. okundu bilgisi yok");
  });
  it("rejects false calendar dates, unsafe URLs, unknown fields, negative prices and broken XML characters", () => {
    const valid = { ...blankOfferContent, title: "Teklif" };
    expect(offerContentSchema.safeParse({ ...valid, issuedOn: "2026-02-30" }).success).toBe(false);
    expect(offerContentSchema.safeParse({ ...valid, amount: "-1" }).success).toBe(false);
    expect(offerContentSchema.safeParse({ ...valid, vatRate: "101" }).success).toBe(false);
    expect(offerContentSchema.safeParse({ ...valid, need: "x\u0000y" }).success).toBe(false);
    expect(offerContentSchema.safeParse({ ...valid, internalNote: "secret" }).success).toBe(false);
    expect(offerContentSchema.safeParse({ ...valid, issuedOn: "2026-10-30", validUntil: "2026-10-15" }).success).toBe(false);
    expect(salesMutationSchema.safeParse({ action: "profile", customerId: ids.firm, version: 0, profile: { relationship: "prospect", website: "javascript:alert(1)", source: "", rationale: "", sector: "", activities: [], tags: [] } }).success).toBe(false);
  });
});

describe("shareable offer documents", () => {
  it("calculates explicit VAT modes without rounding through binary floats", () => {
    const legacy = { ...snapshot, lines: [], amount: "10000" };
    expect(offerPriceLines(legacy)).toEqual([["Net bedel", "10.000,00 TRY"], ["KDV %20", "2.000,00 TRY"], ["Toplam", "12.000,00 TRY"]]);
    expect(offerPriceLines({ ...legacy, vatMode: "inclusive", amount: "12000" })).toEqual(offerPriceLines(legacy));
    expect(offerPriceLines({ ...legacy, amount: null })[0][1]).toBe("Belirlenecek");
    expect(missingOfferFields({ ...blankOfferContent, title: "Taslak" })).toContain("Bedel");
  });
  it("escapes customer text and exports only whitelisted snapshot fields", () => {
    const data = { ...snapshot, companyName: '<script>alert("x")</script>', internalNote: "PRIVATE NOTE", otherFirm: "OTHER FIRM" };
    const html = renderSalesOffer(data, "sent", "data:image/png;base64,AA==");
    expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>");
    expect(html).not.toContain("PRIVATE NOTE"); expect(html).not.toContain("OTHER FIRM"); expect(html).toContain("<img");
    expect(renderSalesOffer({ ...data, amount: null }, "draft", null)).toContain("TASLAK");
  });
  it("separates recurring and one-time charges and excludes optional integrations from the base price", () => {
    const quote = { ...snapshot, lines: [...snapshot.lines,
      { description: "Kurulum", category: "setup" as const, billingPeriod: "one_time" as const, quantity: "1", unit: "hizmet", unitPrice: "3000", optional: false },
      { description: "ERP entegrasyonu", category: "integration" as const, billingPeriod: "one_time" as const, quantity: "1", unit: "hizmet", unitPrice: "5000", optional: true }] };
    const groups = offerPriceGroups(quote);
    expect(groups.find((g) => g.period === "monthly")?.rows.at(-1)).toEqual(["Aylık toplam", "12.000,00 TRY"]);
    expect(groups.find((g) => g.period === "one_time")?.rows.at(-1)).toEqual(["Tek seferlik toplam", "3.600,00 TRY"]);
    const html = renderSalesOffer(quote, "draft", null);
    expect(html).toContain("İSTEĞE BAĞLI İLAVE HİZMETLER"); expect(html).not.toContain("%50"); expect(html).not.toContain("Pilot Çalışma");
    expect(missingOfferFields(quote)).not.toContain("ERP entegrasyonu bedeli");
  });
  it("creates an editable Word package with the real logo and native text", () => {
    const logo = readFileSync("public/brand/muhendis-kafasi-logo.png");
    const docx = buildSalesOfferDocx({ ...snapshot, title: "Çalışma & kapsam" }, "sent", logo);
    expect(docx.readUInt32LE(0)).toBe(0x04034b50);
    const parts = new Map<string, Buffer>(); let offset = 0;
    while (docx.readUInt32LE(offset) === 0x04034b50) {
      const size = docx.readUInt32LE(offset + 18), nameLength = docx.readUInt16LE(offset + 26), extra = docx.readUInt16LE(offset + 28);
      const name = docx.subarray(offset + 30, offset + 30 + nameLength).toString();
      const start = offset + 30 + nameLength + extra; parts.set(name, docx.subarray(start, start + size)); offset = start + size;
    }
    expect(parts.get("word/media/logo.png")).toEqual(logo);
    expect(parts.get("word/document.xml")?.toString()).toContain("Çalışma &amp; kapsam");
    expect(parts.get("word/document.xml")?.toString()).toContain('w:pStyle w:val="Title"');
    expect(parts.get("word/_rels/document.xml.rels")?.toString()).toContain('Target="media/logo.png"');
  });
});

describe("sales migration release boundary", () => {
  it("supports additive UTF-8 tables and exact restrictive compound keys in release builders", () => {
    const sql = readFileSync("drizzle/0035_sales_pipeline.sql", "utf8");
    const statements = sql.split(/--> statement-breakpoint\s*/gu).map((s) => s.trim().replace(/;\s*$/u, ""));
    const analyses = statements.map((s) => analyzeMigrationStatement(s, "0035_sales_pipeline"));
    expect(analyses.filter((a: { type: string }) => a.type === "create-table")).toHaveLength(9);
    expect(sql.match(/ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4/gu)).toHaveLength(9);
    expect(sql).not.toMatch(/\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE)\b(?! restrict)/u);
    const composite = statements.find((s) => s.includes("ADD CONSTRAINT `fk_sales_offer_opportunity`"))!;
    expect(() => analyzeMigrationStatement(composite.replace("ON DELETE restrict", "ON DELETE cascade"), "0035_sales_pipeline")).toThrow();
  });
});
