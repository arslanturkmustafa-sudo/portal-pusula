"use client";

import { offerStatusLabels, type SalesData, type SalesOffer } from "@/features/sales/model";
import styles from "./sales-workspace.module.css";

const date = (value: string) => new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
const documentHref = (offerId: string, revision: number, format: string) => `/api/sales?${new URLSearchParams({ offerId, revision: String(revision), format })}`;

export function SalesOfferRecords({ data, offers, busy, showCompany = false, onEdit, onStatus }: Readonly<{
  data: SalesData; offers: SalesOffer[]; busy: boolean; showCompany?: boolean;
  onEdit: (offer: SalesOffer) => void; onStatus: (offer: SalesOffer) => void;
}>) {
  return <>{offers.map((offer) => {
    const firm = data.firms.find((item) => item.customerId === offer.customerId);
    const opportunity = data.opportunities.find((item) => item.id === offer.opportunityId);
    const canWrite = data.capabilities.canWriteOffers && firm && !firm.archived;
    return <article className={styles.record} key={offer.id}>
      {showCompany ? <p className={styles.offerCompany}>{firm?.displayName ?? offer.revisions[0]?.snapshot.companyName}</p> : null}
      <div className={styles.sectionTitle}><h3>{offer.offerNumber}</h3><span className={styles.badge}>{offerStatusLabels[offer.status]}</span></div>
      <p>{offer.revisions[0]?.snapshot.title}</p>
      <p className={styles.help}>{opportunity?.title}{showCompany ? ` · ${data.projects.find((item) => item.id === offer.projectId)?.displayName ?? ""}` : ""}</p>
      <div className={styles.actions}>
        {canWrite && offer.status !== "accepted" ? <button disabled={busy} onClick={() => onEdit(offer)}>Yeni sürüm</button> : null}
        {canWrite && !["accepted", "withdrawn"].includes(offer.status) ? <button disabled={busy} onClick={() => onStatus(offer)}>Gönderim / Sonuç kaydet</button> : null}
      </div>
      <details className={styles.revisions} open><summary>{offer.revisions.length} teklif sürümü</summary>{offer.revisions.map((revision) => <div className={styles.revision} key={revision.id}>
        <div><strong>Sürüm {revision.revision}</strong><small>{date(revision.createdAtUtc)} · {revision.snapshot.recipientName || "Muhatap belirlenecek"}</small></div>
        <a href={documentHref(offer.id, revision.revision, "print")} target="_blank" rel="noopener noreferrer">Aç / PDF kaydet</a>
        <a href={documentHref(offer.id, revision.revision, "docx")}>Word belgesi</a>
      </div>)}</details>
      {offer.events.length ? <details><summary>Gönderim ve sonuç geçmişi</summary>{offer.events.map((event) => <p className={styles.help} key={event.id}>
        v{event.revision} · {offerStatusLabels[event.status]} · İşlem: {event.occurredAtUtc ? date(event.occurredAtUtc) : "Tarih bilinmiyor"}<br />Kayıt: {date(event.recordedAtUtc)}{event.note ? ` · ${event.note}` : ""}
      </p>)}</details> : null}
    </article>;
  })}</>;
}
