import { z } from "zod";
import { communicationLabels, stageLabels, offerStatusLabels } from "./model";

export const salesId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const text = (max = 2000) => z.string().trim().max(max).refine((s) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(s), "Metin geçersiz kontrol karakterleri içeriyor.");
const required = (max = 191) => text(max).min(1);
const optionalId = salesId.nullable().default(null);
export const salesDate = z.iso.date().refine((s) => s >= "1000-01-01" && s <= "9999-12-31");
const optionalDate = salesDate.nullable().default(null);
const optionalTime = z.iso.datetime({ offset: true }).refine((s) => Number.isFinite(Date.parse(s)) && s.slice(0, 4) >= "1000").nullable().default(null);
const version = z.number().int().min(1).max(4_294_967_294);
const email = z.union([z.literal(""), z.email().max(254)]);
const taxonomyLabel = required(100);
const labels = z.array(taxonomyLabel).max(20).refine((items) => new Set(items.map((s) => s.toLocaleLowerCase("tr-TR"))).size === items.length, "Aynı seçenek birden fazla seçilemez.");
export const profileSchema = z.object({
  relationship: z.enum(["prospect", "customer"]), website: z.union([z.literal(""), z.url().max(500).refine((s) => /^https?:\/\//u.test(s))]),
  source: text(1000), rationale: text(), sector: text(100), activities: labels, tags: labels,
}).strict();
export const contactSchema = z.object({ name: required(), role: text(191), email, phone: text(32), source: text(1000),
  evidence: z.enum(["published", "inferred", "delivered"]), active: z.boolean().default(true) }).strict()
  .refine((s) => s.evidence !== "delivered" || s.email.length > 0, "Teslim teyidi için adres gerekir.");
export const offerLineSchema = z.object({ description: required(2000), category: z.enum(["subscription", "service", "setup", "integration"]),
  billingPeriod: z.enum(["monthly", "one_time"]), quantity: z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,4})?$/u).refine((s) => Number(s) > 0),
  unit: text(40), unitPrice: z.string().regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/u).nullable(), optional: z.boolean() }).strict();
export const offerContentSchema = z.object({ title: required(), need: text(4000), solution: text(4000), scope: text(6000),
  deliverables: text(4000), schedule: text(2000), amount: z.string().regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/u).nullable(),
  currency: z.enum(["TRY", "USD", "EUR"]), vatMode: z.enum(["exclusive", "inclusive", "exempt"]),
  vatRate: z.string().regex(/^(?:\d{1,2}(?:\.\d{1,2})?|100(?:\.0{1,2})?)$/u).nullable(),
  paymentTerms: text(2000), issuedOn: optionalDate, validUntil: optionalDate, lines: z.array(offerLineSchema).max(30).default([]),
  issuerAddress: text(500).default(""), issuerEmail: email.default(""), issuerPhone: text(64).default(""), preparedBy: text(191).default(""),
  recipientAddress: text(500).default(""), additionalTerms: text(6000).default(""),
}).strict().refine((s) => !s.validUntil || !s.issuedOn || s.validUntil >= s.issuedOn, "Geçerlilik tarihi teklif tarihinden önce olamaz.");

export const salesMutationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("firm"), customerId: optionalId, displayName: required(), shortCode: z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/u),
    projectIds: z.array(salesId).min(1).max(100).refine((s) => new Set(s).size === s.length), profile: profileSchema, version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("profile"), customerId: salesId, profile: profileSchema, version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("contact"), customerId: salesId, id: optionalId, contact: contactSchema, version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("opportunity"), customerId: salesId, id: optionalId, projectId: salesId, title: required(),
    stage: z.enum(Object.keys(stageLabels) as [keyof typeof stageLabels, ...Array<keyof typeof stageLabels>]), note: text(4000), version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("interaction"), customerId: salesId, projectId: salesId, opportunityId: optionalId, contactId: optionalId, parentId: optionalId,
    channel: z.enum(["email", "phone", "meeting"]), direction: z.enum(["outbound", "inbound", "note"]), occurredAtUtc: optionalTime,
    address: text(254), contactName: text(191), subject: required(), summary: text(4000), documentRef: text(1000),
    status: z.enum(Object.keys(communicationLabels) as [keyof typeof communicationLabels, ...Array<keyof typeof communicationLabels>]),
  }).strict(),
  z.object({ action: z.literal("followup"), customerId: salesId, opportunityId: salesId, version,
    title: required(), dueOn: salesDate, assigneeName: text(191), taskVersion: version.nullable().default(null) }).strict(),
  z.object({ action: z.literal("template"), id: optionalId, name: required(), content: offerContentSchema, version: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("offer"), customerId: salesId, opportunityId: salesId, id: optionalId, version: z.number().int().min(0),
    offerNumber: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]{0,63}$/u), contactId: optionalId,
    templateId: optionalId, templateVersion: version.nullable().default(null), issuerName: required(), content: offerContentSchema }).strict(),
  z.object({ action: z.literal("offerStatus"), customerId: salesId, id: salesId, version,
    status: z.enum(Object.keys(offerStatusLabels) as [keyof typeof offerStatusLabels, ...Array<keyof typeof offerStatusLabels>]),
    occurredAtUtc: optionalTime, note: text(2000) }).strict(),
]);
export type SalesMutation = z.infer<typeof salesMutationSchema>;

export function missingOfferFields(content: z.infer<typeof offerContentSchema>): string[] {
  const fields: [string, unknown][] = [["Kapsam", content.scope],
    ...(!content.lines?.length ? [["Bedel", content.amount] as [string, unknown]] : []), ["Ödeme koşulları", content.paymentTerms],
    ["Teklif tarihi", content.issuedOn], ["Geçerlilik tarihi", content.validUntil]];
  if (content.vatMode !== "exempt") fields.push(["KDV oranı", content.vatRate]);
  if (content.lines?.length && content.lines.every((line) => line.optional)) fields.push(["Ana hizmet kalemi", null]);
  for (const line of content.lines ?? []) if (!line.optional && line.unitPrice === null) fields.push([`${line.description} bedeli`, null]);
  return fields.filter(([, value]) => value === null || value === "").map(([name]) => name);
}
