export const communicationLabels = {
  not_sent: "Henüz gönderilmedi",
  unknown: "Teslim bilgisi belirsiz",
  address_missing: "doğru iletişim adresi bulunamadı.",
  delivered: "sunucuya ulaştı. okundu bilgisi yok",
  opened: "okundu ancak dönüş yok",
  negative: "olumsuz dönüş",
  positive: "olumlu dönüş",
} as const;
export type CommunicationStatus = keyof typeof communicationLabels;
export const stageLabels = {
  candidate: "Aday", contacted: "İlk temas", meeting: "Görüşme",
  discovery: "İhtiyaç / kapsam değerlendirmesi", proposal: "Teklif",
  negotiation: "Müzakere", won: "Kazanıldı", lost: "Kaybedildi", on_hold: "Beklemede",
} as const;
export type SalesStage = keyof typeof stageLabels;
export const offerStatusLabels = { draft: "Taslak", sent: "Gönderildi", accepted: "Kabul edildi", rejected: "Reddedildi", withdrawn: "Geri çekildi" } as const;
export type OfferStatus = keyof typeof offerStatusLabels;
export const evidenceLabels = { published: "Yayımlanmış adres", inferred: "Tahmini adres", delivered: "Teslimi teyit edilmiş adres" } as const;
export type AddressEvidence = keyof typeof evidenceLabels;
export const standardTaxonomy = {
  sector: ["Perakende", "Lojistik", "Üretim", "Eğitim", "Hizmet", "İnşaat"],
  activity: ["Gıda perakendeciliği", "Elektronik mağazacılığı", "Ev ve yaşam ürünleri", "Depolama ve dağıtım", "E-ticaret"],
  tag: ["Zincir mağaza", "Çoklu depo", "E-ticaret", "Bölgesel dağıtım"],
} as const;
export type TaxonomyKind = keyof typeof standardTaxonomy;
export type FirmProfile = {
  customerId: string; relationship: "prospect" | "customer"; website: string;
  source: string; rationale: string; sector: string; activities: string[]; tags: string[]; version: number;
};
export type SalesFirm = FirmProfile & { displayName: string; shortCode: string; archived: boolean;
  projects: { id: string; displayName: string }[]; lastContactAtUtc: string | null;
  communicationStatus: CommunicationStatus | null; contactName: string | null;
};
export type SalesContact = { id: string; customerId: string; name: string; role: string; email: string;
  phone: string; source: string; evidence: AddressEvidence; active: boolean; version: number };
export type SalesOpportunity = { id: string; customerId: string; projectId: string; title: string;
  stage: SalesStage; note: string; taskId: string | null; version: number;
  nextAction: string | null; followUpOn: string | null; assigneeName: string | null;
  taskStatus: string | null; taskVersion: number | null };
export type SalesInteraction = { id: string; customerId: string; projectId: string;
  opportunityId: string | null; contactId: string | null; parentId: string | null;
  channel: "email" | "phone" | "meeting"; direction: "outbound" | "inbound" | "note";
  occurredAtUtc: string | null; recordedAtUtc: string; address: string; contactName: string;
  subject: string; summary: string; documentRef: string; status: CommunicationStatus };
export type OfferLine = { description: string; category: "subscription" | "service" | "setup" | "integration";
  billingPeriod: "monthly" | "one_time"; quantity: string; unit: string; unitPrice: string | null; optional: boolean };
export type OfferContent = { title: string; need: string; solution: string; scope: string;
  deliverables: string; schedule: string; amount: string | null; currency: "TRY" | "USD" | "EUR";
  vatMode: "exclusive" | "inclusive" | "exempt"; vatRate: string | null; paymentTerms: string;
  issuedOn: string | null; validUntil: string | null; lines: OfferLine[];
  issuerAddress: string; issuerEmail: string; issuerPhone: string; preparedBy: string;
  recipientAddress: string; additionalTerms: string };
export type OfferSnapshot = OfferContent & { companyName: string; recipientName: string;
  recipientRole: string; recipientEmail: string; issuerName: string; offerNumber: string;
  revision: number; templateName: string | null; templateVersion: number | null; customerCode?: string; recipientPhone?: string };
export type SalesTemplate = { id: string; name: string; content: OfferContent; version: number };
export type SalesOfferRevision = { id: string; offerId: string; revision: number; snapshot: OfferSnapshot; createdAtUtc: string };
export type SalesOffer = { id: string; customerId: string; projectId: string; opportunityId: string;
  offerNumber: string; status: OfferStatus; currentRevision: number; version: number;
  revisions: SalesOfferRevision[]; events: { id: string; revision: number; status: OfferStatus; occurredAtUtc: string | null; recordedAtUtc: string; note: string }[] };
export type SalesCapabilities = { canWrite: boolean; canReadOffers: boolean; canWriteOffers: boolean; canPlan: boolean; canAssign: boolean };
export type SalesData = { firms: SalesFirm[]; contacts: SalesContact[]; opportunities: SalesOpportunity[];
  interactions: SalesInteraction[]; offers: SalesOffer[]; templates: SalesTemplate[];
  projects: { id: string; displayName: string }[]; taxonomy: Record<TaxonomyKind, string[]>;
  capabilities: SalesCapabilities };
export const blankOfferContent: OfferContent = { title: "", need: "", solution: "", scope: "", deliverables: "", schedule: "",
  amount: null, currency: "TRY", vatMode: "exclusive", vatRate: null, paymentTerms: "", issuedOn: null, validUntil: null,
  lines: [], issuerAddress: "", issuerEmail: "", issuerPhone: "", preparedBy: "", recipientAddress: "", additionalTerms: "" };
export const muhendisKafasiOfferDetails = { issuerAddress: "Adapazarı / Sakarya", issuerEmail: "marslanturk@muhendiskafasi.com.tr", issuerPhone: "0 (554) 766 11 68", preparedBy: "Mustafa Arslantürk" };
export const starterTemplates: { name: string; content: OfferContent }[] = [
  { name: "OptiPusula yazılım ve hizmet", content: { ...blankOfferContent, title: "OptiPusula Yazılım ve Hizmet Teklifi",
    lines: [{ description: "OptiPusula yazılım kullanımı", category: "subscription", billingPeriod: "monthly", quantity: "1", unit: "abonelik", unitPrice: null, optional: false }] } },
  { name: "Yazılım kullanımı", content: { ...blankOfferContent, title: "Yazılım kullanım teklifi", scope: "Ürün, kullanım kapsamı, kullanıcı sayısı ve destek koşulları belirtilecektir." } },
  { name: "Danışmanlık", content: { ...blankOfferContent, title: "Danışmanlık hizmet teklifi", scope: "Hizmet başlıkları, çalışma sıklığı ve kapsam sınırları belirtilecektir." } },
];
