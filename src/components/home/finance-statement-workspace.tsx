"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { FinanceStatementUpload, statementAmount, statementDate } from "@/components/home/finance-statement-upload";
import styles from "@/components/home/finance-statement-workspace.module.css";
import type {
  StatementImportHistory,
  StatementTargetType,
} from "@/features/finance/statement-import-types";
import { redirectToPortalLogin } from "@/platform/navigation/portal-return-path";

const statementApi = "/api/finance/statement-imports";

type Access = Readonly<{ canWrite: boolean }> | null;

type Target = Readonly<{
  id: string;
  displayName: string;
  bankName: string | null;
  status: "active" | "inactive";
  lastFour?: string | null;
  accountType?: "bank" | "cash";
}>;

type TargetList = Readonly<{
  key: string;
  state: "error" | "ready";
  targets: readonly Target[];
}>;

const targetLabels = { bank: "Banka hesabı", card: "Kredi kartı" };

async function readHistory(targetId: string, targetType: StatementTargetType, {
  before,
  signal,
}: { before?: string; signal?: AbortSignal }) {
  const query = new URLSearchParams({ targetId, targetType });
  if (before) query.set("before", before);
  const response = await fetch(`${statementApi}?${query}`, { cache: "no-store", signal });
  if (response.status === 401) {
    if (!signal?.aborted) redirectToPortalLogin();
    return null;
  }
  if (!response.ok) throw new Error("Statement history request failed");
  return (await response.json()) as StatementImportHistory;
}

function StatementHistory({ targetId, targetType }: {
  targetId: string;
  targetType: StatementTargetType;
}) {
  const [history, setHistory] = useState<StatementImportHistory | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void readHistory(targetId, targetType, { signal: controller.signal })
      .then((data) => { if (data && !controller.signal.aborted) setHistory(data); })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [targetId, targetType, retry]);

  async function loadMore() {
    if (loadingMore || !history?.nextCursor) return;
    setLoadingMore(true);
    setError(false);
    try {
      const next = await readHistory(targetId, targetType, { before: history.nextCursor });
      if (next) setHistory({ rows: [...history.rows, ...next.rows], nextCursor: next.nextCursor });
    } catch {
      setError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="statement-history-title">
      <div className={styles.heading}>
        <h2 id="statement-history-title">Kaydedilen ekstre hareketleri</h2>
        {history && <span>{history.rows.length} hareket gösteriliyor</span>}
      </div>
      {error && (
        <div className={styles.actions}>
          <p role="alert" className={styles.error}>Ekstre geçmişi yüklenemedi.</p>
          <button type="button" className="text-action" onClick={() => {
            if (history) void loadMore();
            else {
              setError(false);
              setRetry(retry + 1);
            }
          }}>Yeniden dene</button>
        </div>
      )}
      {history ? history.rows.length > 0 ? (
        <>
          <div className={styles.tableViewport} role="region" aria-label="Kaydedilen hareketler tablosu" tabIndex={0}>
            <table className={styles.table}>
              <thead><tr><th scope="col">Tarih</th><th scope="col">Açıklama</th><th scope="col">Tutar</th></tr></thead>
              <tbody>{history.rows.map((row) => (
                <tr key={row.id}>
                  <td>{statementDate(row.occurredOn)}</td>
                  <td>{row.description}</td>
                  <td className={styles.amount}>{statementAmount(row.amount, row.currency)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {history.nextCursor && !error && (
            <button type="button" className="text-action" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? "Yükleniyor…" : "Daha fazla göster"}
            </button>
          )}
        </>
      ) : <p>Seçili hesap veya kart için henüz ekstre hareketi yok.</p>
        : !error && <p role="status">Hareketler yükleniyor…</p>}
    </section>
  );
}

export function FinanceStatementWorkspace({ bankAccess, cardAccess }: {
  bankAccess: Access;
  cardAccess: Access;
}) {
  const [targetType, setTargetType] = useState<StatementTargetType>(bankAccess ? "bank" : "card");
  const [targetId, setTargetId] = useState("");
  const [selectionVersion, setSelectionVersion] = useState(0);
  const [retry, setRetry] = useState(0);
  const [loadedTargets, setLoadedTargets] = useState<TargetList | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const requestKey = `${targetType}:${selectionVersion}:${retry}`;
  const current = loadedTargets?.key === requestKey ? loadedTargets : null;
  const target = current?.targets.find((option) => option.id === targetId);
  const canWrite = Boolean((targetType === "bank" ? bankAccess : cardAccess)?.canWrite);

  useEffect(() => {
    const controller = new AbortController();
    const endpoint = targetType === "bank" ? "/api/finance/accounts" : "/api/finance/cards";
    void fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        if (response.status === 401) return redirectToPortalLogin();
        if (!response.ok) throw new Error("Statement targets request failed");
        const result = (await response.json()) as { accounts?: Target[]; cards?: Target[] };
        const targets = targetType === "bank"
          ? (result.accounts ?? []).filter((account) => account.accountType === "bank")
          : result.cards ?? [];
        if (!controller.signal.aborted) setLoadedTargets({ key: requestKey, state: "ready", targets });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadedTargets({ key: requestKey, state: "error", targets: [] });
      });
    return () => controller.abort();
  }, [requestKey, targetType]);

  return (
    <div className={styles.workspace}>
      <section className={styles.panel} aria-labelledby="statement-target-title">
        <h2 id="statement-target-title">Hesap veya kart seçin</h2>
        <div className={styles.fields}>
          {bankAccess && cardAccess && (
            <label className={styles.field}>
              Ekstre türü
              <select value={targetType} onChange={(event) => {
                setTargetType(event.target.value as StatementTargetType);
                setTargetId("");
                setSelectionVersion((version) => version + 1);
              }}>
                <option value="bank">Banka hesabı</option>
                <option value="card">Kredi kartı</option>
              </select>
            </label>
          )}
          <label className={styles.field}>
            {targetLabels[targetType]}
            <select disabled={!current || current.targets.length === 0} value={targetId}
              onChange={(event) => setTargetId(event.target.value)}>
              <option value="">{current ? "Seçin" : "Yükleniyor…"}</option>
              {current?.targets.map((option) => (
                <option key={option.id} value={option.id}>
                  {[option.displayName, option.bankName, option.lastFour && `•••• ${option.lastFour}`,
                    option.status === "inactive" && "Pasif"].filter(Boolean).join(" · ")}
                </option>
              ))}
            </select>
          </label>
        </div>
        {current?.state === "error" && (
          <div className={styles.actions}>
            <p className={styles.error} role="alert">Hesap veya kart listesi yüklenemedi.</p>
            <button type="button" className="text-action" onClick={() => setRetry(retry + 1)}>Yeniden dene</button>
          </div>
        )}
        {current?.state === "ready" && current.targets.length === 0 && (
          <p>Ekstre eklemek için önce {targetLabels[targetType].toLocaleLowerCase("tr-TR")} tanımlayın. {" "}
            <Link className="text-action" href={targetType === "bank" ? "/finans/hesaplar" : "/finans/kartlar"}>
              {targetType === "bank" ? "Kasa ve bankalar" : "Kartlar ve ödeme planı"}
            </Link>
          </p>
        )}
      </section>
      {target && (
        <>
          {canWrite && target.status === "active" && <FinanceStatementUpload
            key={`${targetType}:${target.id}`}
            targetId={target.id}
            targetType={targetType}
            targetName={target.displayName}
            onSaved={() => setHistoryRevision((revision) => revision + 1)}
          />}
          <StatementHistory key={`${targetType}:${target.id}:${historyRevision}`} targetId={target.id} targetType={targetType} />
        </>
      )}
    </div>
  );
}
