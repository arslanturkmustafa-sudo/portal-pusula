"use client";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useWorkspace } from "@/components/portal/workspace-context";
import { blankOfferContent, muhendisKafasiOfferDetails, communicationLabels, evidenceLabels, stageLabels, starterTemplates,
  type OfferContent, type OfferLine, type SalesContact, type SalesData, type SalesFirm, type SalesInteraction, type SalesOffer, type SalesOpportunity, type SalesTemplate } from "@/features/sales/model";
import { missingOfferFields } from "@/features/sales/validation";
import styles from "./sales-workspace.module.css";

export type SalesSave = (input: unknown) => Promise<boolean>;
type Common = { save: SalesSave; busy: boolean; close: () => void };
const str = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
const nullable = (data: FormData, key: string) => str(data, key) || null;
const decimal = (data: FormData, key: string) => str(data, key).replace(",", ".") || null;
const utc = (data: FormData, key: string) => str(data, key) ? new Date(`${str(data, key)}:00+03:00`).toISOString() : null;
const form = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); return new FormData(event.currentTarget); };
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function Editor({ title, busy, close, children, onSubmit }: Common & { title: string; children: ReactNode; onSubmit: (e: FormEvent<HTMLFormElement>) => void }) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLInputElement>("input:not([type=hidden]),select,textarea")?.focus(); }, []);
  return <section className={styles.editor} aria-label={title}><div className={styles.toolbar}><h2>{title}</h2><button type="button" disabled={busy} onClick={close}>Vazgeç</button></div>
    <form ref={ref} onSubmit={onSubmit}><fieldset disabled={busy}>{children}<div className={styles.actions}><button className={styles.primary} type="submit">{busy ? "Kaydediliyor…" : "Kaydet"}</button></div></fieldset></form></section>;
}
function Field({ label, name, value = "", required = false, max = 191, type = "text" }: { label: string; name: string; value?: string | null; required?: boolean; max?: number; type?: string }) {
  return <label>{label}<input name={name} type={type} defaultValue={value ?? ""} required={required} maxLength={max} /></label>;
}
function Text({ label, name, value = "", max = 2000 }: { label: string; name: string; value?: string; max?: number }) {
  return <label>{label}<textarea name={name} defaultValue={value} maxLength={max} rows={3} /></label>;
}
function Options({ name, label, options, initial }: { name: string; label: string; options: readonly string[]; initial: string[] }) {
  const [selected, setSelected] = useState(initial); const [draft, setDraft] = useState("");
  function add(value: string) { const s = value.trim(); if (s && !selected.some((a) => a.localeCompare(s, "tr-TR", { sensitivity: "base" }) === 0) && selected.length < 20) setSelected([...selected, s]); setDraft(""); }
  return <div className={styles.optionPicker}><span>{label}</span><input type="hidden" name={name} value={JSON.stringify(selected)} />
    <div className={styles.chips}>{selected.map((s) => <button type="button" key={s} onClick={() => setSelected(selected.filter((item) => item !== s))} aria-label={`${s} seçimini kaldır`}>{s} ×</button>)}</div>
    <select aria-label={`${label} seç`} value="" onChange={(e) => add(e.target.value)}><option value="">Seçenek ekle</option>{options.filter((s) => !selected.includes(s)).map((s) => <option key={s}>{s}</option>)}</select>
    <div className={styles.inline}><input aria-label={`Yeni ${label.toLocaleLowerCase("tr-TR")} seçeneği`} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={100} placeholder="Yeni seçenek" /><button type="button" onClick={() => add(draft)} disabled={!draft.trim()}>Ekle</button></div>
  </div>;
}
function ProfileFields({ firm, data }: { firm?: SalesFirm; data: SalesData }) {
  return <><div className={styles.fields}><label>Firma niteliği<select name="relationship" defaultValue={firm?.relationship ?? "prospect"}><option value="prospect">Aday firma</option><option value="customer">Müşteri</option></select></label>
    <Field label="Web sitesi" name="website" type="url" max={500} value={firm?.website} /><label>Sektör<input name="sector" list="sales-sectors" maxLength={100} defaultValue={firm?.sector ?? ""} placeholder="Seçin veya yeni sektör yazın" /><datalist id="sales-sectors">{data.taxonomy.sector.map((s) => <option key={s} value={s} />)}</datalist></label></div>
    <div className={styles.fields}><Options name="activities" label="Faaliyet alanları" options={data.taxonomy.activity} initial={firm?.activities ?? []} /><Options name="tags" label="İş yapısı etiketleri" options={data.taxonomy.tag} initial={firm?.tags ?? []} /></div>
    <Text label="Bulunma kaynağı" name="source" value={firm?.source} max={1000} /><Text label="Neden uygun aday" name="rationale" value={firm?.rationale} /></>;
}
function profile(data: FormData) { return { relationship: str(data, "relationship"), website: str(data, "website"), sector: str(data, "sector"), source: str(data, "source"), rationale: str(data, "rationale"), activities: JSON.parse(str(data, "activities")), tags: JSON.parse(str(data, "tags")) }; }
export function FirmEditor({ data, firm, ...common }: Common & { data: SalesData; firm?: SalesFirm }) {
  const [existing, setExisting] = useState(""); const selected = firm ?? data.firms.find((f) => f.customerId === existing);
  return <Editor {...common} title={firm ? "Firma profilini düzenle" : "Aday firma kaydı"} onSubmit={(e) => { const d = form(e); void common.save(firm ? { action: "profile", customerId: firm.customerId, version: firm.version, profile: profile(d) } : { action: "firm", customerId: selected?.customerId ?? null, version: selected?.version ?? 0, displayName: selected?.displayName ?? str(d, "displayName"), shortCode: selected?.shortCode ?? str(d, "shortCode").toUpperCase(), projectIds: selected ? selected.projects.map((p) => p.id) : d.getAll("projectIds"), profile: profile(d) }); }}>
    {!firm ? <label>Mevcut firmaya bağla<select value={existing} onChange={(e) => setExisting(e.target.value)}><option value="">Yeni firma oluştur</option>{data.firms.filter((f) => !f.archived).map((f) => <option key={f.customerId} value={f.customerId}>{f.displayName}</option>)}</select></label> : null}
    {!selected ? <><div className={styles.fields}><Field label="Firma adı" name="displayName" required /><Field label="Kısa kod" name="shortCode" required max={32} /></div><label>İlgili projeler<select name="projectIds" required multiple size={Math.min(4, Math.max(data.projects.length, 2))}>{data.projects.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}</select></label><p className={styles.help}>Bir veya daha fazla proje seçin. Firma aynı kimlikle müşteri ve sözleşme akışında kullanılacaktır.</p></> : <p>{selected.displayName} · Proje bağlantıları Müşteriler ekranından yönetilir.</p>}
    <ProfileFields key={selected?.customerId ?? "new"} data={data} firm={selected} />
  </Editor>;
}
export function ContactEditor({ firm, contact, ...common }: Common & { firm: SalesFirm; contact?: SalesContact }) {
  return <Editor {...common} title={contact ? "Muhatabı düzenle" : "Muhatap / iletişim adresi ekle"} onSubmit={(e) => { const d = form(e); void common.save({ action: "contact", customerId: firm.customerId, id: contact?.id ?? null, version: contact?.version ?? 0, contact: { name: str(d, "name"), role: str(d, "role"), email: str(d, "email"), phone: str(d, "phone"), source: str(d, "source"), evidence: str(d, "evidence"), active: str(d, "active") === "true" } }); }}>
    <div className={styles.fields}><Field name="name" label="Ad soyad / Birim" required value={contact?.name} /><Field name="role" label="Görev" value={contact?.role} /><Field name="email" label="E-posta" type="email" max={254} value={contact?.email} /><Field name="phone" label="Telefon" max={32} value={contact?.phone} /></div>
    <Text name="source" label="Adresin kaynağı / Teyit açıklaması" value={contact?.source} max={1000} /><div className={styles.fields}><label>Adres bilgisi<select name="evidence" defaultValue={contact?.evidence ?? "inferred"}>{Object.entries(evidenceLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label>Kullanım durumu<select name="active" defaultValue={contact?.active === false ? "false" : "true"}><option value="true">Aktif</option><option value="false">Kullanılmıyor</option></select></label></div><p className={styles.help}>Teslim teyidi adresin sunucusuna ulaşıldığını gösterir. Muhatabın kimliğini veya okuduğunu doğrulamaz.</p>
  </Editor>;
}
export function OpportunityEditor({ firm, opportunity, ...common }: Common & { firm: SalesFirm; opportunity?: SalesOpportunity }) {
  return <Editor {...common} title={opportunity ? "Satış fırsatını düzenle" : "Satış fırsatı aç"} onSubmit={(e) => { const d = form(e); void common.save({ action: "opportunity", customerId: firm.customerId, id: opportunity?.id ?? null, version: opportunity?.version ?? 0, projectId: opportunity?.projectId ?? str(d, "projectId"), title: str(d, "title"), stage: str(d, "stage"), note: str(d, "note") }); }}>
    <Field name="title" label="Fırsat / Hizmet adı" required value={opportunity?.title} /><div className={styles.fields}><label>Proje<select name="projectId" required defaultValue={opportunity?.projectId} disabled={!!opportunity}>{firm.projects.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}</select></label><label>Satış aşaması<select name="stage" defaultValue={opportunity?.stage ?? "candidate"}>{Object.entries(stageLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div>
    <Text name="note" label="İhtiyaç / İç not / Sonuç gerekçesi" value={opportunity?.note} max={4000} /><p className={styles.help}>Kazanıldı seçildiğinde aynı firma müşteri olarak işaretlenir. Sözleşme, alacak ve tahsilat ayrıca yönetilir.</p>
  </Editor>;
}
export function FollowUpEditor({ opportunity, canAssign, ...common }: Common & { opportunity: SalesOpportunity; canAssign: boolean }) {
  return <Editor {...common} title="Sonraki işlemi planla" onSubmit={(e) => { const d = form(e); void common.save({ action: "followup", customerId: opportunity.customerId, opportunityId: opportunity.id, version: opportunity.version, taskVersion: opportunity.taskVersion, title: str(d, "title"), dueOn: str(d, "dueOn"), assigneeName: str(d, "assigneeName") }); }}>
    <Field name="title" label="Yapılacak işlem" required value={opportunity.nextAction} /><div className={styles.fields}><Field name="dueOn" label="Takip tarihi" type="date" required value={opportunity.followUpOn} />{canAssign ? <Field name="assigneeName" label="Sorumlu adı (isteğe bağlı)" value={opportunity.assigneeName} /> : null}</div><p className={styles.help}>Görevler ve Günüm ekranlarına bağlıdır. Açık takip görevi güncellenir; tamamlanmış takipten sonra yeni görev oluşturulur.</p>
  </Editor>;
}
export function InteractionEditor({ firm, data, parent, ...common }: Common & { firm: SalesFirm; data: SalesData; parent?: SalesInteraction }) {
  const [contactId, setContactId] = useState(parent?.contactId ?? ""); const [channel, setChannel] = useState(parent?.channel ?? "email");
  const contact = data.contacts.find((c) => c.id === contactId);
  const opportunities = data.opportunities.filter((o) => o.customerId === firm.customerId);
  const [opportunityId, setOpportunityId] = useState(parent?.opportunityId ?? "");
  const projectId = opportunities.find((o) => o.id === opportunityId)?.projectId;
  return <Editor {...common} title={parent ? "İletişime durum / yanıt ekle" : "İletişim kaydet"} onSubmit={(e) => { const d = form(e); void common.save({ action: "interaction", customerId: firm.customerId, projectId: parent?.projectId ?? projectId ?? str(d, "projectId"), opportunityId: parent?.opportunityId ?? (opportunityId || null), contactId: parent?.contactId ?? (contactId || null), parentId: parent?.id ?? null,
    channel: parent?.channel ?? channel, direction: str(d, "direction"), occurredAtUtc: utc(d, "occurredAtUtc"), address: parent?.address ?? str(d, "address"), contactName: parent?.contactName ?? str(d, "contactName"), subject: str(d, "subject"), summary: str(d, "summary"), documentRef: str(d, "documentRef"), status: str(d, "status") }); }}>
    {parent ? <p>Önceki kayıt: {parent.subject} · {parent.address || parent.contactName}. Yeni bilgi bu kayda bağlanır; geçmiş değişmez.</p> : <><div className={styles.fields}><label>Fırsat<select value={opportunityId} onChange={(e) => setOpportunityId(e.target.value)}><option value="">Firmaya genel iletişim</option>{opportunities.map((o) => <option key={o.id} value={o.id}>{o.title}</option>)}</select></label><label>Proje<select key={projectId} name="projectId" defaultValue={projectId} disabled={!!projectId} required>{firm.projects.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}</select></label><label>Muhatap<select value={contactId} onChange={(e) => setContactId(e.target.value)}><option value="">Elle belirt</option>{data.contacts.filter((c) => c.customerId === firm.customerId && c.active).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.email || c.phone}</option>)}</select></label><label>İletişim kanalı<select value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)}><option value="email">E-posta</option><option value="phone">Telefon</option><option value="meeting">Görüşme</option></select></label></div>
      <div key={`${contactId}-${channel}`} className={styles.fields}><Field name="contactName" label="Muhatap adı" value={contact?.name} /><Field name="address" label={channel === "email" ? "Kullanılan e-posta adresi" : "Telefon / Görüşme yeri"} value={channel === "email" ? contact?.email : contact?.phone} max={254} /></div></>}
    <div className={styles.fields}><label>Kayıt türü<select name="direction" defaultValue={parent ? "note" : "outbound"}><option value="outbound">Giden iletişim</option><option value="inbound">Gelen yanıt</option><option value="note">Durum güncellemesi / Not</option></select></label><Field name="occurredAtUtc" label="Gerçek işlem tarihi ve saati (İstanbul)" type="datetime-local" /><label>İletişim durumu<select name="status" defaultValue={parent?.status ?? "unknown"}>{Object.entries(communicationLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div>
    <p className={styles.help}>Geçmiş işlem tarihi bilinmiyorsa boş bırakın. Sisteme kayıt tarihi ayrıca tutulur. Gönderim, teslim ve okunma bilgileri elle belirtilir.</p>
    <Field name="subject" label="Konu" required value={parent?.subject} /><Text name="summary" label="İçerik özeti / Yanıt / Açıklama" max={4000} /><Field name="documentRef" label="Gönderilen belge / Sunum sürümü" max={1000} />
  </Editor>;
}

const contentLabels: [keyof OfferContent, string, number][] = [["need", "İhtiyaç", 4000], ["solution", "Önerilen çözüm", 4000], ["scope", "Çalışma kapsamı", 6000], ["deliverables", "Teslim edilecek çıktılar", 4000]];
function PriceLineEditor({ content }: { content: OfferContent }) {
  const [lines, setLines] = useState<OfferLine[]>(() => content.lines?.length ? content.lines.map((line) => ({ ...line })) : content.amount !== null ? [{ description: "Hizmet bedeli", category: "service", billingPeriod: "one_time", quantity: "1", unit: "hizmet", unitPrice: content.amount, optional: false }] : []);
  function add(category: OfferLine["category"]) { setLines([...lines, { description: category === "subscription" ? "Yazılım kullanımı" : category === "integration" ? "Entegrasyon hizmeti" : "Hizmet / kurulum", category, billingPeriod: category === "subscription" ? "monthly" : "one_time", quantity: "1", unit: "hizmet", unitPrice: null, optional: category === "integration" }]); }
  function change(index: number, value: Partial<OfferLine>) { setLines(lines.map((line, i) => i === index ? { ...line, ...value } : line)); }
  return <section className={styles.priceEditor}><div className={styles.sectionTitle}><h3>Hizmet ve ücret kalemleri</h3><span>{lines.length} kalem</span></div><input type="hidden" name="lines" value={JSON.stringify(lines)} />
    {lines.map((line, i) => <div className={styles.priceRow} key={i}><div className={styles.sectionTitle}><strong>Kalem {i + 1}</strong><button type="button" onClick={() => setLines(lines.filter((_, index) => i !== index))}>Kalemi kaldır</button></div>
      <label>Açıklama / Kapsam<input required maxLength={2000} aria-label={`Kalem ${i + 1} açıklaması`} value={line.description} onChange={(e) => change(i, { description: e.target.value })} /></label>
      <div className={styles.fields}><label>Kalem türü<select value={line.category} onChange={(e) => change(i, { category: e.target.value as OfferLine["category"] })}><option value="subscription">Yazılım kullanımı</option><option value="service">Hizmet</option><option value="setup">Kurulum</option><option value="integration">Entegrasyon</option></select></label><label>Ücret dönemi<select value={line.billingPeriod} onChange={(e) => change(i, { billingPeriod: e.target.value as OfferLine["billingPeriod"] })}><option value="monthly">Aylık</option><option value="one_time">Tek seferlik</option></select></label><label>Miktar<input required value={line.quantity} onChange={(e) => change(i, { quantity: e.target.value })} aria-label={`Kalem ${i + 1} miktarı`} /></label><label>Birim<input maxLength={40} value={line.unit} onChange={(e) => change(i, { unit: e.target.value })} aria-label={`Kalem ${i + 1} birimi`} /></label><label>Birim bedeli<input value={line.unitPrice ?? ""} onChange={(e) => change(i, { unitPrice: e.target.value || null })} aria-label={`Kalem ${i + 1} birim bedeli`} placeholder="Daha sonra belirtilebilir" /></label></div>
      <label className={styles.checkbox}><input type="checkbox" checked={line.optional} onChange={(e) => change(i, { optional: e.target.checked })} />İsteğe bağlı ilave kalem; ana bedellere dahil etme</label></div>)}
    {!lines.length ? <p className={styles.help}>Aylık yazılım kullanımı, tek seferlik hizmet ve isteğe bağlı entegrasyon bedellerini ayrı ekleyin.</p> : null}
    <div className={styles.actions}><button type="button" disabled={lines.length >= 30} onClick={() => add("subscription")}>+ Aylık kullanım</button><button type="button" disabled={lines.length >= 30} onClick={() => add("service")}>+ Hizmet / kurulum</button><button type="button" disabled={lines.length >= 30} onClick={() => add("integration")}>+ Entegrasyon</button></div>
  </section>;
}
function ContentFields({ content }: { content: OfferContent }) {
  return <><Field name="title" label="Teklif başlığı" required value={content.title} /><div className={styles.fields}><Field name="issuedOn" label="Teklif tarihi" type="date" value={content.issuedOn} /><Field name="validUntil" label="Geçerlilik tarihi" type="date" value={content.validUntil} /><label>Para birimi<select name="currency" defaultValue={content.currency}><option>TRY</option><option>USD</option><option>EUR</option></select></label><label>KDV biçimi<select name="vatMode" defaultValue={content.vatMode}><option value="exclusive">KDV hariç</option><option value="inclusive">KDV dahil</option><option value="exempt">KDV muaf</option></select></label><Field name="vatRate" label="KDV oranı (%)" value={content.vatRate} /></div>
    <PriceLineEditor content={content} />
    <details className={styles.offerFields}><summary>Kapsam ve hizmet açıklamaları</summary>{contentLabels.map(([key, label, max]) => <Text key={key} name={key} label={label} value={String(content[key] ?? "")} max={max} />)}</details>
    <div className={styles.fields}><Text name="schedule" label="Çalışma takvimi" value={content.schedule} /><Text name="paymentTerms" label="Ödeme koşulları" value={content.paymentTerms} /></div><Text name="additionalTerms" label="Diğer şartlar / Entegrasyon kapsamı" value={content.additionalTerms} max={6000} />
    <details className={styles.offerFields}><summary>Hazırlayan ve firma bilgileri</summary><div className={styles.fields}><Field name="issuerAddress" label="Hazırlayan kurumun adresi" value={content.issuerAddress} max={500} /><Field name="issuerEmail" label="Hazırlayan kurumun e-postası" type="email" value={content.issuerEmail} max={254} /><Field name="issuerPhone" label="Hazırlayan kurumun telefonu" value={content.issuerPhone} max={64} /><Field name="preparedBy" label="Teklifi hazırlayan" value={content.preparedBy} /><Field name="recipientAddress" label="Firma adresi (isteğe bağlı)" value={content.recipientAddress} max={500} /></div></details>
  </>;
}
function contentFrom(d: FormData) { return { title: str(d, "title"), need: str(d, "need"), solution: str(d, "solution"), scope: str(d, "scope"), deliverables: str(d, "deliverables"), schedule: str(d, "schedule"), paymentTerms: str(d, "paymentTerms"), amount: null, currency: str(d, "currency"), vatMode: str(d, "vatMode"), vatRate: str(d, "vatMode") === "exempt" ? null : decimal(d, "vatRate"), issuedOn: nullable(d, "issuedOn"), validUntil: nullable(d, "validUntil"), lines: (JSON.parse(str(d, "lines")) as OfferLine[]).map((line) => ({ ...line, quantity: line.quantity.replace(",", "."), unitPrice: line.unitPrice?.replace(",", ".") ?? null })), issuerAddress: str(d, "issuerAddress"), issuerEmail: str(d, "issuerEmail"), issuerPhone: str(d, "issuerPhone"), preparedBy: str(d, "preparedBy"), recipientAddress: str(d, "recipientAddress"), additionalTerms: str(d, "additionalTerms") }; }
export function TemplateEditor({ template, ...common }: Common & { template?: SalesTemplate }) {
  const workspace = useWorkspace();
  const [starter, setStarter] = useState(-1); const initial = { ...blankOfferContent, ...(starter < 0 ? template?.content : starterTemplates[starter].content), ...(!template && workspace.code === "default" ? muhendisKafasiOfferDetails : {}) };
  return <Editor {...common} title={template ? "Teklif şablonunu düzenle" : "Teklif şablonu oluştur"} onSubmit={(e) => { const d = form(e); void common.save({ action: "template", id: template?.id ?? null, version: template?.version ?? 0, name: str(d, "name"), content: contentFrom(d) }); }}>
    {!template ? <label>Başlangıç içeriği<select value={starter} onChange={(e) => setStarter(Number(e.target.value))}><option value={-1}>Boş şablon</option>{starterTemplates.map((t, i) => <option key={t.name} value={i}>{t.name}</option>)}</select></label> : null}
    <div key={starter}><Field name="name" label="Şablon adı" required value={starter < 0 ? template?.name : starterTemplates[starter].name} /><ContentFields content={initial} /></div><p className={styles.help}>Şablonu değiştirmek daha önce oluşturulmuş teklifleri değiştirmez. Bedel ve koşullar firma teklifinde tamamlanabilir.</p>
  </Editor>;
}
export function OfferEditor({ firm, data, opportunity, offer, ...common }: Common & { firm: SalesFirm; data: SalesData; opportunity: SalesOpportunity; offer?: SalesOffer }) {
  const workspace = useWorkspace(); const [templateId, setTemplateId] = useState("");
  const template = data.templates.find((t) => t.id === templateId); const snapshot = offer?.revisions[0]?.snapshot;
  const opti = firm.projects.find((p) => p.id === opportunity.projectId)?.displayName.toLocaleLowerCase("tr-TR").includes("opti");
  const initial = { ...blankOfferContent, ...(opti && !offer && !template ? starterTemplates[0].content : {}), ...(workspace.code === "default" ? muhendisKafasiOfferDetails : {}), ...(template?.content ?? snapshot), issuedOn: (template?.content ?? snapshot)?.issuedOn ?? today() };
  return <Editor {...common} title={offer ? `Yeni teklif sürümü · ${offer.offerNumber}` : `Teklif hazırla · ${firm.displayName}`} onSubmit={(e) => { const d = form(e); void common.save({ action: "offer", customerId: firm.customerId, opportunityId: opportunity.id, id: offer?.id ?? null, version: offer?.version ?? 0, offerNumber: offer?.offerNumber ?? str(d, "offerNumber"), contactId: nullable(d, "contactId"), templateId: templateId || null, templateVersion: template?.version ?? null, issuerName: str(d, "issuerName"), content: contentFrom(d) }); }}>
    <p>{opportunity.title} · {firm.projects.find((p) => p.id === opportunity.projectId)?.displayName}</p>
    <div className={styles.fields}><Field name="offerNumber" label="Teklif numarası" required max={64} value={offer?.offerNumber} /><Field name="issuerName" label="Hazırlayan kurum" required value={snapshot?.issuerName ?? workspace.displayName} /><label>Muhatap<select name="contactId" defaultValue={data.contacts.find((c) => c.customerId === firm.customerId && c.name === snapshot?.recipientName && c.email === snapshot?.recipientEmail)?.id ?? ""}><option value="">Daha sonra belirt</option>{data.contacts.filter((c) => c.customerId === firm.customerId && c.active).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.email}</option>)}</select></label></div>
    <label>Şablondan içerik al<select value={templateId} onChange={(e) => setTemplateId(e.target.value)}><option value="">{offer ? "Mevcut sürümün içeriği" : "Boş teklif"}</option>{data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} · v{t.version}</option>)}</select></label>
    <div key={templateId}><ContentFields content={initial} /></div><p className={styles.help}>Eksik alanlar taslakta gösterilir. Her kayıt yeni bir sürüm oluşturur. Eski sürümlerin içeriği korunur. Gönderim ayrıca kaydedilir.</p>
  </Editor>;
}
export function OfferStatusEditor({ offer, ...common }: Common & { offer: SalesOffer }) {
  const options = offer.status === "draft" ? ["sent", "withdrawn"] : offer.status === "sent" ? ["accepted", "rejected", "withdrawn"] : ["withdrawn"];
  const labels: Record<string, string> = { sent: "Gönderildi", accepted: "Kabul edildi", rejected: "Reddedildi", withdrawn: "Geri çekildi" };
  const missing = missingOfferFields(offer.revisions[0].snapshot);
  return <Editor {...common} title={`Teklif sonucunu kaydet · ${offer.offerNumber}`} onSubmit={(e) => { const d = form(e); void common.save({ action: "offerStatus", customerId: offer.customerId, id: offer.id, version: offer.version, status: str(d, "status"), occurredAtUtc: utc(d, "occurredAtUtc"), note: str(d, "note") }); }}>
    {missing.length ? <p className={styles.help}>Gönderim öncesi tamamlanacak alanlar: {missing.join(", ")}. Muhatap da seçilmiş olmalıdır.</p> : null}
    <label>Durum<select name="status">{options.map((key) => <option key={key} value={key}>{labels[key]}</option>)}</select></label><Field name="occurredAtUtc" label="Gerçek işlem tarihi ve saati (İstanbul)" type="datetime-local" /><Text name="note" label="Yanıt / Sonuç açıklaması" /><p className={styles.help}>Bu işlem e-posta göndermez. Gerçek gönderim veya yanıt bilgisini kaydeder.</p>
  </Editor>;
}
