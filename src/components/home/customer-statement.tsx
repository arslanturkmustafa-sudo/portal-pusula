"use client";

import Decimal from "decimal.js";
import Link from "next/link";
import { useState } from "react";

import styles from "./customer-statement.module.css";

export type StatementReceivable = Readonly<{
  id: string;
  customerId: string;
  description: string;
  dueOn: string;
  projectName: string | null;
  sourceType: "contract_month" | "opening_balance";
  status: string;
  recordState?: "active" | "voided";
  totalAmount: string;
  collectedAmount: string;
  outstandingAmount: string;
  collections?: readonly Readonly<{
    id: string;
    amount: string;
    collectedOn: string;
    entryType: "collection" | "reversal";
    reversed: boolean;
    targetAccountName?: string | null;
  }>[];
}>;

function money(value: string): string {
  return new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY" }).format(Number(value));
}

function date(value: string): string {
  return new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul" }).format(new Date(`${value}T12:00:00Z`));
}

function sum(records: readonly StatementReceivable[], field: "totalAmount" | "collectedAmount" | "outstandingAmount"): string {
  return records.reduce((total, record) => total.plus(record[field]), new Decimal(0)).toFixed(4);
}

export function CustomerStatement({
  customerId,
  customerName,
  receivables,
  state,
  canReadAccounts = false,
  showReceivables = false,
}: Readonly<{
  customerId: string;
  customerName: string;
  receivables: readonly StatementReceivable[];
  state: "error" | "loading" | "ready";
  canReadAccounts?: boolean;
  showReceivables?: boolean;
}>) {
  const [sourceFilter, setSourceFilter] = useState("all");
  const scoped = state === "ready" ? receivables.filter((record) => record.customerId === customerId) : [];
  const active = scoped.filter((record) => record.status !== "voided" && record.recordState !== "voided");
  const visible = active.filter((record) => sourceFilter === "all" || record.sourceType === sourceFilter);
  const opening = active.filter((record) => record.sourceType === "opening_balance");
  const totals = [
    ["Toplam alacak", sum(active, "totalAmount")],
    ["Net tahsilat", sum(active, "collectedAmount")],
    ["Kalan alacak / firmanın borcu", sum(active, "outstandingAmount")],
    ["Geçmiş alacak", sum(opening, "totalAmount")],
    ["Geçmiş alacaktan tahsil edilen", sum(opening, "collectedAmount")],
    ["Geçmiş alacaktan kalan", sum(opening, "outstandingAmount")],
  ];
  const movements = scoped.flatMap((record) => (record.collections ?? []).map((collection) => ({ record, collection })))
    .sort((left, right) => right.collection.collectedOn.localeCompare(left.collection.collectedOn) || right.collection.id.localeCompare(left.collection.id));

  return (
    <section className={styles.statement} aria-label={`${customerName} cari hesabı`}>
      <header className={styles.heading}>
        <div>
          <p className="section-kicker">Firma cari hesabı</p>
          <h3>{customerName} · Cari hesap</h3>
          <p>Geçmiş alacaklar ve aylık hizmet bedelleri, tahsilatlar düşüldükten sonra kalan bakiyeyle birlikte gösterilir.</p>
        </div>
        {showReceivables ? <Link className="text-action" href={`/finans?customerId=${encodeURIComponent(customerId)}`}>Finansta aç</Link> : null}
      </header>
      {state === "error" ? <p className="entry-error" role="alert">Firmanın cari kayıtlarına ulaşılamadı.</p> : null}
      <dl className={styles.totals} aria-label="Firma cari özeti">
        {totals.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{state === "ready" ? money(value) : "—"}</dd></div>)}
      </dl>
      {showReceivables ? (
        <>
          <h4>Alacak dökümü</h4>
          <label className={styles.filter}>Alacak türü
            <select value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}>
              <option value="all">Tüm alacaklar</option>
              <option value="opening_balance">Geçmiş alacaklar</option>
              <option value="contract_month">Aylık hizmet alacakları</option>
            </select>
          </label>
          <div className="finance-table-wrap">
            <table className="finance-table" aria-label="Firma alacak dökümü">
              <thead><tr><th scope="col">Alacak</th><th scope="col">Proje</th><th scope="col">Vade</th><th scope="col">Toplam</th><th scope="col">Tahsil</th><th scope="col">Kalan</th><th scope="col">Durum</th></tr></thead>
              <tbody>
                {visible.map((record) => <tr key={record.id}>
                  <td data-label="Alacak"><strong>{record.description}</strong><small>{record.sourceType === "opening_balance" ? "Geçmiş alacak" : "Aylık hizmet"}</small></td>
                  <td data-label="Proje">{record.projectName ?? "Proje atanmamış"}</td>
                  <td data-label="Vade">{date(record.dueOn)}</td>
                  <td data-label="Toplam">{money(record.totalAmount)}</td>
                  <td data-label="Tahsil">{money(record.collectedAmount)}</td>
                  <td data-label="Kalan">{money(record.outstandingAmount)}</td>
                  <td data-label="Durum">{({ open: "Açık", overdue: "Gecikmiş", paid: "Tahsil edildi", partial: "Kısmi tahsilat", voided: "Geçersiz" } as Record<string, string>)[record.status] ?? record.status}</td>
                </tr>)}
                {visible.length === 0 ? <tr><td className="empty-row" colSpan={7}>{state === "loading" ? "Cari kayıtlar yükleniyor…" : state === "error" ? "Kayıtlar görüntülenemiyor." : "Seçilen türde firma alacak kaydı yok."}</td></tr> : null}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
      <h4>Tahsilat dökümü</h4>
      <p className={styles.note}>Ters kayıtlar tahsilatı azaltır; net tahsilat ve kalan bakiye bu düzeltmeleri içerir.</p>
      <div className="finance-table-wrap">
        <table className="finance-table" aria-label="Firma tahsilat dökümü">
          <thead><tr><th scope="col">Tarih</th><th scope="col">İlgili alacak</th><th scope="col">Proje</th><th scope="col">Tutar</th>{canReadAccounts ? <th scope="col">Kasa / banka</th> : null}<th scope="col">İşlem</th></tr></thead>
          <tbody>
            {movements.map(({ record, collection }) => <tr key={collection.id}>
              <td data-label="Tarih">{date(collection.collectedOn)}</td>
              <td data-label="İlgili alacak"><strong>{record.description}</strong><small>{record.sourceType === "opening_balance" ? "Geçmiş alacak" : "Aylık hizmet"}</small></td>
              <td data-label="Proje">{record.projectName ?? "Proje atanmamış"}</td>
              <td data-label="Tutar">{money(new Decimal(collection.amount).abs().times(collection.entryType === "reversal" ? -1 : 1).toFixed(4))}</td>
              {canReadAccounts ? <td data-label="Kasa / banka">{collection.targetAccountName ?? "Hesap belirtilmemiş (eski kayıt)"}</td> : null}
              <td data-label="İşlem">{collection.entryType === "reversal" ? "Tahsilat ters kaydı" : collection.reversed ? "Tahsilat (ters kaydedildi)" : "Tahsilat"}</td>
            </tr>)}
            {movements.length === 0 ? <tr><td className="empty-row" colSpan={canReadAccounts ? 6 : 5}>{state === "loading" ? "Tahsilatlar yükleniyor…" : state === "error" ? "Tahsilatlar görüntülenemiyor." : "Bu firma için tahsilat kaydı yok."}</td></tr> : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
