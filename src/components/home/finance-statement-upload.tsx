"use client";

import { useMemo, useState, type ReactNode } from "react";

import styles from "@/components/home/finance-statement-workspace.module.css";
import {
  formatStatementCell,
  parseStatementRows,
  readStatementFile,
  suggestStatementColumns,
  type StatementColumnMapping,
  type StatementTable,
} from "@/features/finance/statement-file";
import {
  MAX_STATEMENT_ROWS,
  statementRowIdentity,
  type StatementImportResult,
  type StatementImportRow,
  type StatementTargetType,
} from "@/features/finance/statement-import-types";
import { redirectToPortalLogin } from "@/platform/navigation/portal-return-path";

const PAGE_SIZE = 30;

type ColumnField = Exclude<keyof StatementColumnMapping, "headerRow">;
type NumberFormat = "auto" | "tr" | "en";
type AmountDirection = "normal" | "reverse" | "";

type UploadTarget = Readonly<{
  targetId: string;
  targetName: string;
  targetType: StatementTargetType;
  onSaved: () => void;
}>;

export function statementDate(value: string) {
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

export function statementAmount(value: string, currency: string) {
  const [integer, decimals = ""] = value.replace(/^-/, "").split(".");
  const fraction = decimals.replace(/0+$/, "").padEnd(2, "0");
  const sign = value.startsWith("-") ? "−" : "+";
  return `${sign}${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${fraction} ${currency}`;
}

function ColumnSelect({ label, value, options, onChange }: {
  label: string;
  value: number | null;
  options: ReactNode;
  onChange: (value: number | null) => void;
}) {
  return (
    <label className={styles.field}>
      {label}
      <select value={value ?? ""} onChange={(event) => {
        onChange(event.target.value === "" ? null : Number(event.target.value));
      }}>
        <option value="">Sütun seçilmedi</option>
        {options}
      </select>
    </label>
  );
}

function StatementReview({ table, targetId, targetName, targetType, onSaved }: UploadTarget & {
  table: StatementTable;
}) {
  const suggested = useMemo(() => suggestStatementColumns(table), [table]);
  const [mapping, setMapping] = useState(suggested);
  const [splitAmounts, setSplitAmounts] = useState(suggested.amount === null && (
    suggested.debit !== null || suggested.credit !== null
  ));
  const [direction, setDirection] = useState<AmountDirection>(targetType === "card" ? "" : "normal");
  const [numberFormat, setNumberFormat] = useState<NumberFormat>("auto");
  const [currency, setCurrency] = useState("TRY");
  const [selection, setSelection] = useState<Set<number> | null>(null);
  const [savedLines, setSavedLines] = useState(() => new Set<number>());
  const [page, setPage] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [result, setResult] = useState<StatementImportResult | null>(null);

  const requiresDirection = targetType === "card" && !splitAmounts && mapping.direction === null;
  const hasRequiredMapping = mapping.date !== null && mapping.description !== null && (
    splitAmounts ? mapping.credit !== null || mapping.debit !== null : mapping.amount !== null
  );
  const ready = hasRequiredMapping && (!requiresDirection || direction !== "");
  const { rows, issues } = useMemo(() => {
    if (!ready) return { rows: [], issues: [] };
    const parsed = parseStatementRows(table, {
      ...mapping,
      amount: splitAmounts ? null : mapping.amount,
      debit: splitAmounts ? mapping.debit : null,
      credit: splitAmounts ? mapping.credit : null,
      direction: splitAmounts ? null : mapping.direction,
    }, { defaultCurrency: currency, numberFormat, reverseSign: direction === "reverse" });
    const occurrences = new Map<string, number>();
    return {
      issues: parsed.issues,
      rows: parsed.rows.map(({ line, ...row }) => {
        const key = statementRowIdentity(row);
        const occurrence = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, occurrence);
        return { line, row: { ...row, occurrence } satisfies StatementImportRow };
      }),
    };
  }, [currency, direction, mapping, numberFormat, ready, splitAmounts, table]);

  const count = rows.length;
  const first = page * PAGE_SIZE;
  const pageRows = rows.slice(first, first + PAGE_SIZE);
  const available = rows.filter(({ line }) => !savedLines.has(line));
  const selected = selection ?? new Set(available.slice(0, MAX_STATEMENT_ROWS).map(({ line }) => line));
  const columnCount = table.rows.reduce((width, row) => Math.max(width, row.length), 0);
  const columnLabels = Array.from({ length: columnCount }, (_, index) => {
    const heading = formatStatementCell(table.rows[mapping.headerRow]?.[index] ?? null).trim();
    const sample = table.rows.slice(mapping.headerRow + 1, mapping.headerRow + 9)
      .map((row) => formatStatementCell(row[index] ?? null).trim()).find(Boolean);
    const label = (heading || sample || "").slice(0, 75);
    return <option key={index} value={index}>{`${index + 1}. sütun${label ? ` · ${label}` : ""}`}</option>;
  });

  function resetPreview() {
    setSelection(null);
    setSavedLines(new Set());
    setPage(0);
    setSaveError("");
    setResult(null);
  }

  function changeColumn(field: ColumnField, value: number | null) {
    setMapping({ ...mapping, [field]: value });
    resetPreview();
  }

  function toggleRow(line: number) {
    if (saving) return;
    const next = new Set(selected);
    if (next.has(line)) next.delete(line);
    else if (next.size < MAX_STATEMENT_ROWS) next.add(line);
    setSelection(next);
  }

  async function save() {
    if (saving || selected.size === 0 || selected.size > MAX_STATEMENT_ROWS) return;
    setSaving(true);
    setSaveError("");
    setResult(null);
    const batch = rows.filter(({ line }) => !savedLines.has(line) && selected.has(line));
    try {
      const response = await fetch("/api/finance/statement-imports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId, targetType, rows: batch.map(({ row }) => row) }),
      });
      if (response.status === 401) return redirectToPortalLogin();
      if (!response.ok) {
        const errors: Record<number, string> = {
          400: "Bazı hareketler doğrulanamadı. Tarih ve tutar sütunlarını kontrol edin.",
          403: "Bu hesap veya karta ekstre yükleme yetkiniz yok.",
          404: "Seçilen hesap veya kart bulunamadı.",
          409: "Pasif hesap veya karta yeni hareket eklenemez.",
          413: "Seçilen satırlar birlikte çok büyük. Daha az satırla yeniden deneyin.",
        };
        setSaveError(errors[response.status] ?? "Hareketler kaydedilemedi. Yeniden deneyin.");
        return;
      }
      setResult((await response.json()) as StatementImportResult);
      setSavedLines(new Set([...savedLines, ...batch.map(({ line }) => line)]));
      setSelection(new Set());
      onSaved();
    } catch {
      setSaveError("Sonuç alınamadı. Bağlantıyı kontrol edip aynı satırları yeniden kaydedebilirsiniz.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <fieldset className={styles.reviewControls} disabled={saving}>
        <div className={styles.fields}>
          <label className={styles.field}>
            Dosyada yazmayan para birimi
            <select value={currency} onChange={(event) => { setCurrency(event.target.value); resetPreview(); }}>
              <option value="TRY">TRY · Türk lirası</option>
              <option value="USD">USD · ABD doları</option>
              <option value="EUR">EUR · Euro</option>
              <option value="GBP">GBP · Sterlin</option>
              <option value="CHF">CHF · İsviçre frangı</option>
            </select>
          </label>
          <label className={styles.field}>
            Tutarların yönü
            <select value={direction} onChange={(event) => {
              setDirection(event.target.value as AmountDirection);
              resetPreview();
            }}>
              {targetType === "card" && <option value="">{requiresDirection ? "Tutar yönünü seçin" : "Sütunlara göre"}</option>}
              <option value="normal">{targetType === "bank" ? "Artı tutar hesaba giriş" : "Artı tutar ödeme veya iade"}</option>
              <option value="reverse">{targetType === "bank" ? "Artı tutar hesaptan çıkış" : "Artı tutar harcama"}</option>
            </select>
          </label>
        </div>
        <details className={styles.mapping} open={!hasRequiredMapping || undefined}>
          <summary>Sütunları ve sayı biçimini düzenle</summary>
          <div className={styles.fields}>
            <label className={styles.field}>
              Başlık satırı (0 = başlık yok)
              <input type="number" min={0} max={table.rows.length} value={mapping.headerRow + 1}
                onChange={(event) => {
                  const value = event.target.valueAsNumber;
                  if (!Number.isInteger(value) || value < 0 || value > table.rows.length) return;
                  setMapping({ ...mapping, headerRow: value - 1 });
                  resetPreview();
                }} />
            </label>
            <label className={styles.field}>
              Sayı biçimi
              <select value={numberFormat} onChange={(event) => {
                setNumberFormat(event.target.value as NumberFormat);
                resetPreview();
              }}>
                <option value="auto">Otomatik</option>
                <option value="tr">1.234,56</option>
                <option value="en">1,234.56</option>
              </select>
            </label>
            <ColumnSelect label="Tarih" value={mapping.date} options={columnLabels} onChange={(value) => changeColumn("date", value)} />
            <ColumnSelect label="Açıklama" value={mapping.description} options={columnLabels} onChange={(value) => changeColumn("description", value)} />
            <label className={styles.field}>
              Tutar sütunları
              <select value={splitAmounts ? "split" : "single"} onChange={(event) => {
                setSplitAmounts(event.target.value === "split");
                resetPreview();
              }}>
                <option value="single">Tek tutar sütunu</option>
                <option value="split">Ayrı borç ve alacak sütunları</option>
              </select>
            </label>
            {splitAmounts ? <>
              <ColumnSelect label="Borç / çıkış" value={mapping.debit} options={columnLabels} onChange={(value) => changeColumn("debit", value)} />
              <ColumnSelect label="Alacak / giriş" value={mapping.credit} options={columnLabels} onChange={(value) => changeColumn("credit", value)} />
            </> : <>
              <ColumnSelect label="Tutar" value={mapping.amount} options={columnLabels} onChange={(value) => changeColumn("amount", value)} />
              <ColumnSelect label="Borç / alacak yönü (isteğe bağlı)" value={mapping.direction} options={columnLabels} onChange={(value) => changeColumn("direction", value)} />
            </>}
            <ColumnSelect label="Para birimi (isteğe bağlı)" value={mapping.currency} options={columnLabels} onChange={(value) => changeColumn("currency", value)} />
            <ColumnSelect label="İşlem referansı (isteğe bağlı)" value={mapping.reference} options={columnLabels} onChange={(value) => changeColumn("reference", value)} />
          </div>
        </details>
      </fieldset>
      {!hasRequiredMapping && <p>Tarih, açıklama ve tutar sütunlarını seçin.</p>}
      {hasRequiredMapping && !ready && <p>Önizlemeyi görmek için kart ekstresindeki artı tutarların yönünü seçin.</p>}
      {ready && issues.length > 0 && (
        <details className={styles.issues} open={count === 0 || undefined}>
          <summary>{issues.length} satır aktarıma alınmadı</summary>
          <ul>{issues.slice(0, 15).map((issue, index) => (
            <li key={`${issue.line}:${index}`}>{issue.line > 0 ? `Satır ${issue.line} · ` : ""}{issue.message}</li>
          ))}</ul>
          {issues.length > 15 && <p>İlk 15 uyarı gösteriliyor. Sütun eşlemelerini ve dosyayı kontrol edin.</p>}
        </details>
      )}
      {ready && count === 0 && <p>Seçilen sütunlardan kaydedilebilecek hareket bulunamadı.</p>}
      {count > 0 && (
        <section className={styles.preview} aria-label="Aktarım önizlemesi">
          <div className={styles.heading}>
            <h3>Aktarım önizlemesi</h3>
            <span>{count} hareket · {selected.size} seçili</span>
          </div>
          <div className={styles.actions}>
            <button type="button" className="text-action" disabled={saving || available.length === 0}
              onClick={() => setSelection(new Set(available.slice(0, MAX_STATEMENT_ROWS).map(({ line }) => line)))}>
              {available.length > MAX_STATEMENT_ROWS ? `İlk ${MAX_STATEMENT_ROWS} hareketi seç` : "Kalan hareketleri seç"}
            </button>
            <button type="button" className="text-action" disabled={saving || selected.size === 0}
              onClick={() => setSelection(new Set())}>Seçimi temizle</button>
          </div>
          <div className={styles.tableViewport} role="region" aria-label="Önizleme tablosu" tabIndex={0}>
            <table className={styles.table}>
              <thead><tr><th scope="col">Seçim</th><th scope="col">Tarih</th><th scope="col">Açıklama</th><th scope="col">Tutar</th></tr></thead>
              <tbody>{pageRows.map(({ line, row }) => (
                <tr key={line}>
                  <td>{savedLines.has(line) ? <span className={styles.small}>İşlendi</span> : (
                    <input type="checkbox" aria-label={`Satır ${line} seçimi`} checked={selected.has(line)}
                      disabled={saving || (!selected.has(line) && selected.size >= MAX_STATEMENT_ROWS)}
                      onChange={() => toggleRow(line)} />
                  )}</td>
                  <td>{statementDate(row.occurredOn)}</td>
                  <td>{row.description}</td>
                  <td className={styles.amount}>{statementAmount(row.amount, row.currency)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {count > PAGE_SIZE && (
            <div className={styles.pagination}>
              <button type="button" className="text-action" disabled={page === 0} onClick={() => setPage(page - 1)}>Önceki</button>
              <span>{first + 1}–{Math.min(first + PAGE_SIZE, count)} / {count}</span>
              <button type="button" className="text-action" disabled={first + PAGE_SIZE >= count} onClick={() => setPage(page + 1)}>Sonraki</button>
            </div>
          )}
          <div className={styles.saveBar}>
            <p>{targetName} için seçtiğiniz satırlar ekstre geçmişine kaydedilir.</p>
            <button className="primary-action" type="button" disabled={saving || selected.size === 0} onClick={() => void save()}>
              {saving ? "Kaydediliyor…" : `${selected.size} hareketi kaydet`}
            </button>
          </div>
        </section>
      )}
      {saveError && <p role="alert" className={styles.error}>{saveError}</p>}
      {result && <p role="status" className={styles.success}>
        {result.importedCount} hareket kaydedildi. {result.duplicateCount > 0 && `${result.duplicateCount} hareket zaten kayıtlıydı.`}
      </p>}
    </>
  );
}

export function FinanceStatementUpload(props: UploadTarget) {
  const [document, setDocument] = useState<{ name: string; tables: StatementTable[] } | null>(null);
  const [sheet, setSheet] = useState(0);
  const [fileRevision, setFileRevision] = useState(0);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");

  async function openFile(file: File) {
    setReading(true);
    setFileError("");
    setDocument(null);
    setSheet(0);
    try {
      const tables = await readStatementFile(file);
      setFileRevision((version) => version + 1);
      setDocument({ name: file.name, tables });
    } catch (error) {
      setFileError(error instanceof Error ? error.message : "Ekstre dosyası okunamadı.");
    } finally {
      setReading(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="statement-upload-title">
      <div className={styles.heading}>
        <h2 id="statement-upload-title">Ekstre yükle</h2>
        <span>CSV, Excel (.xlsx) veya metin içeren PDF</span>
      </div>
      <p>Dosya cihazınızda okunur. Onayladığınız hareketler Portal Pusula’nın ekstre geçmişine kaydedilir. Bakiye ve gider kayıtları için Finans ekranlarındaki mevcut işlemler kullanılır.</p>
      <label className={styles.field}>
        Ekstre dosyası
        <input type="file" accept=".csv,.xlsx,.pdf,text/csv,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={reading} onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void openFile(file);
          }} />
      </label>
      {reading && <p role="status">Ekstre cihazınızda okunuyor…</p>}
      {fileError && <p role="alert" className={styles.error}>{fileError}</p>}
      {document && (
        <>
          <p className={styles.fileName}>{document.name}</p>
          {document.tables.length > 1 && <label className={styles.field}>
            Sayfa
            <select value={sheet} onChange={(event) => setSheet(Number(event.target.value))}>
              {document.tables.map((table, index) => <option key={index} value={index}>{table.name}</option>)}
            </select>
          </label>}
          {document.tables[sheet] && <StatementReview key={`${fileRevision}:${sheet}`} table={document.tables[sheet]} {...props} />}
        </>
      )}
    </section>
  );
}
