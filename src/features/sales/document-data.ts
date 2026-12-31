import Decimal from "decimal.js";
import type { OfferLine, OfferSnapshot, OfferStatus } from "./model";
import { missingOfferFields } from "./validation";

export const escapeSalesText = (value: string) => value.replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
export const offerMoney = (value: Decimal, currency: string) => `${value.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/gu, ".").replace(/\.(\d{2})$/u, ",$1")} ${currency}`;
export const offerDateLabel = (s: string | null) => s ? s.split("-").reverse().join(".") : "Belirlenecek";
export function offerLines(s: OfferSnapshot): OfferLine[] {
  return s.lines?.length ? s.lines : [{ description: "Hizmet bedeli", category: "service", billingPeriod: "one_time", quantity: "1", unit: "hizmet", unitPrice: s.amount, optional: false }];
}
export const lineTotal = (line: OfferLine) => line.unitPrice === null ? null : new Decimal(line.quantity).mul(line.unitPrice);
export function offerPriceGroups(s: OfferSnapshot): { period: OfferLine["billingPeriod"]; title: string; rows: [string, string][] }[] {
  return (["monthly", "one_time"] as const).flatMap((period) => {
    const lines = offerLines(s).filter((line) => !line.optional && line.billingPeriod === period);
    if (!lines.length) return [];
    const title = period === "monthly" ? "Aylık kullanım bedeli" : "Tek seferlik bedeller";
    if (lines.some((line) => line.unitPrice === null)) return [{ period, title, rows: [[period === "monthly" ? "Aylık toplam" : "Tek seferlik toplam", "Belirlenecek"]] as [string, string][] }];
    const amount = lines.reduce((sum, line) => sum.plus(lineTotal(line)!), new Decimal(0));
    const totalLabel = period === "monthly" ? "Aylık toplam" : "Tek seferlik toplam";
    if (s.vatMode === "exempt") return [{ period, title, rows: [["Ara toplam", offerMoney(amount, s.currency)], ["KDV", "Muaf olarak belirtilmiştir"], [totalLabel, offerMoney(amount, s.currency)]] as [string, string][] }];
    if (s.vatRate === null) return [{ period, title, rows: [[s.vatMode === "inclusive" ? "KDV dahil bedel" : "KDV hariç bedel", offerMoney(amount, s.currency)], ["KDV oranı", "Belirlenecek"]] as [string, string][] }];
    const rate = new Decimal(s.vatRate).div(100);
    const net = s.vatMode === "inclusive" ? amount.div(rate.plus(1)) : amount;
    const total = s.vatMode === "inclusive" ? amount : amount.mul(rate.plus(1));
    return [{ period, title, rows: [["Ara toplam", offerMoney(net, s.currency)], [`KDV %${s.vatRate}`, offerMoney(total.minus(net), s.currency)], [totalLabel, offerMoney(total, s.currency)]] as [string, string][] }];
  });
}
export function offerPriceLines(s: OfferSnapshot): [string, string][] {
  if (s.lines?.length) return offerPriceGroups(s).flatMap((group) => group.rows);
  const group = offerPriceGroups(s)[0];
  return group.rows.map(([label, value]) => [label === "Ara toplam" ? "Net bedel" : label === "Tek seferlik toplam" ? "Toplam" : label, value]);
}
export function offerDocumentSections(s: OfferSnapshot): [string, string][] {
  return [["İhtiyaç", s.need], ["Önerilen çözüm", s.solution], ["Çalışma kapsamı", s.scope], ["Teslim edilecek çıktılar", s.deliverables], ["Çalışma takvimi", s.schedule], ["Ödeme koşulları", s.paymentTerms], ["Diğer şartlar", s.additionalTerms ?? ""]];
}
export function offerDraftNotice(s: OfferSnapshot, status: OfferStatus): string {
  const missing = [...missingOfferFields(s), ...(!s.recipientName ? ["Muhatap"] : [])];
  if (status === "withdrawn") return "GERİ ÇEKİLMİŞ TEKLİF";
  if (status === "rejected") return "REDDEDİLMİŞ TEKLİF";
  return status === "draft" || missing.length ? `TASLAK${missing.length ? ` - Tamamlanacak alanlar: ${missing.join(", ")}` : ""}` : "";
}
