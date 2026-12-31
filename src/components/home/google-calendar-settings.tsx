"use client";

import { useEffect, useRef, useState } from "react";

import { useWorkspace } from "@/components/portal/workspace-context";
import { redirectToPortalLogin } from "@/platform/navigation/portal-return-path";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";

import styles from "./google-calendar-settings.module.css";

const descriptions = {
  disabled: {
    title: "Otomatik takvim eşitleme kapalı.",
    help: "Kurulum etkinleştirildiğinde saatli ziyaretleriniz Google Takvim’e otomatik aktarılır.",
  },
  setup_required: {
    title: "Takvim bağlantısının kurulumu tamamlanmalı.",
    help: "Bağlantı ayarları henüz hazır değil. Kurulum tamamlandığında eşitleme otomatik başlayacak.",
  },
  pending: {
    title: "Takvim eşitlemesi bekliyor.",
    help: "İlk aktarım veya son ziyaret değişiklikleri henüz tamamlanmadı.",
  },
  synced: {
    title: "Takvim güncel.",
    help: "Son ziyaret değişiklikleri bağlı Portal Pusula takvimine aktarıldı.",
  },
  retrying: {
    title: "Takvim eşitlemesi yeniden deneniyor.",
    help: "Son aktarım tamamlanamadı. Sistem otomatik olarak yeniden deneyecek.",
  },
  attention: {
    title: "Takvim bağlantısı kontrol edilmeli.",
    help: "Aktarım şu anda tamamlanamıyor. Bağlantı ayarları kontrol edildikten sonra eşitleme sürdürülebilir.",
  },
} as const;

type CalendarStatus = Readonly<{
  status: keyof typeof descriptions;
  lastSyncedAtUtc: string | null;
}>;

function readStatus(value: unknown): CalendarStatus {
  if (!value || typeof value !== "object" || !("status" in value) ||
    typeof value.status !== "string" || !Object.hasOwn(descriptions, value.status) || !("lastSyncedAtUtc" in value) ||
    !(value.lastSyncedAtUtc === null || (typeof value.lastSyncedAtUtc === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(value.lastSyncedAtUtc) &&
      Number.isFinite(Date.parse(value.lastSyncedAtUtc))))) {
    throw new Error("Calendar status is invalid.");
  }
  return { status: value.status as CalendarStatus["status"], lastSyncedAtUtc: value.lastSyncedAtUtc };
}

function formattedTime(value: string): string {
  return new Intl.DateTimeFormat("tr-TR", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Istanbul",
  }).format(new Date(value));
}

function PrimaryCalendarSettings() {
  const [value, setValue] = useState<CalendarStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [manualRequestedAt, setManualRequestedAt] = useState<string | null>(null);
  const [manualError, setManualError] = useState(false);
  const [manualDone, setManualDone] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [fastPolling, setFastPolling] = useState(false);
  const mounted = useRef(true);
  const writeController = useRef<AbortController | null>(null);
  const cooldownDeadline = useRef(0);
  const coolingDown = cooldownSeconds > 0;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; writeController.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!coolingDown) return;
    const update = () => setCooldownSeconds(Math.max(0, Math.ceil((cooldownDeadline.current - Date.now()) / 1000)));
    const timer = window.setInterval(update, 1000);
    window.addEventListener("focus", update);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", update); };
  }, [coolingDown]);
  useEffect(() => {
    if (!fastPolling) return;
    const timer = window.setTimeout(() => setFastPolling(false), 120_000);
    return () => window.clearTimeout(timer);
  }, [fastPolling]);

  useEffect(() => {
    const lifetime = new AbortController();
    let inFlight = false;

    async function load() {
      if (lifetime.signal.aborted || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timeout = window.setTimeout(abort, 12_000);
      lifetime.signal.addEventListener("abort", abort, { once: true });
      try {
        const response = await fetch("/api/settings/calendar", {
          cache: "no-store", credentials: "same-origin", signal: controller.signal,
        });
        if (lifetime.signal.aborted) return;
        if (response.status === 401) { redirectToPortalLogin(); return; }
        if (response.status === 409) {
          setValue({ status: "setup_required", lastSyncedAtUtc: null });
          setFailed(false);
          return;
        }
        if (!response.ok) throw new Error("Calendar status is unavailable.");
        const next = readStatus(await response.json());
        if (lifetime.signal.aborted) return;
        const verifiedManual = manualRequestedAt !== null && next.status === "synced" && next.lastSyncedAtUtc !== null
          && Date.parse(next.lastSyncedAtUtc) >= Date.parse(manualRequestedAt);
        // An earlier success cannot confirm the request just submitted.
        setValue(manualRequestedAt && next.status === "synced" && !verifiedManual ? { ...next, status: "pending" } : next);
        if (verifiedManual) { setFastPolling(false); setManualRequestedAt(null); setManualDone(true); }
        setFailed(false);
      } catch {
        if (!lifetime.signal.aborted) setFailed(true);
      } finally {
        window.clearTimeout(timeout);
        lifetime.signal.removeEventListener("abort", abort);
        inFlight = false;
        if (!lifetime.signal.aborted) setLoading(false);
      }
    }

    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    void load();
    const interval = window.setInterval(refresh, fastPolling ? 5_000 : 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      lifetime.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [manualRequestedAt, fastPolling]);

  async function requestSync() {
    if (writeController.current || cooldownSeconds > 0) return;
    const controller = new AbortController();
    writeController.current = controller;
    setSubmitting(true); setManualError(false); setManualDone(false);
    const timer = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch("/api/settings/calendar/sync", {
        method: "POST", cache: "no-store", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: "{}", signal: controller.signal,
      });
      if (!mounted.current) return;
      if (response.status === 401) { redirectToPortalLogin(); return; }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        const seconds = Number.isInteger(retryAfter) && retryAfter > 0 ? Math.min(60, retryAfter) : 60;
        cooldownDeadline.current = Date.now() + seconds * 1000; setCooldownSeconds(seconds);
        return;
      }
      if (response.status !== 202) throw new Error("Manual calendar request failed.");
      const result: unknown = await response.json();
      if (!result || typeof result !== "object" || !("status" in result) || result.status !== "queued"
        || !("requestedAtUtc" in result) || typeof result.requestedAtUtc !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(result.requestedAtUtc)
        || !Number.isFinite(Date.parse(result.requestedAtUtc))) throw new Error("Manual calendar result is invalid.");
      if (!mounted.current) return;
      setManualRequestedAt(result.requestedAtUtc); setFastPolling(true);
      cooldownDeadline.current = Date.now() + 60_000; setCooldownSeconds(60);
      setValue(previous => previous ? { ...previous, status: "pending" } : previous);
    } catch { if (mounted.current) setManualError(true); }
    finally {
      window.clearTimeout(timer); writeController.current = null;
      if (mounted.current) setSubmitting(false);
    }
  }

  const description = value ? descriptions[value.status] : null;
  const canSync = value !== null && value.status !== "disabled" && value.status !== "setup_required";
  return (
    <section className={styles.panel} aria-labelledby="google-calendar-settings-title">
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          <svg fill="none" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4m10-4v4M3 11h18m-14 4h3m4 0h3" /></svg>
        </span>
        <div><p>Otomatik takvim</p><h2 id="google-calendar-settings-title">Google Takvim</h2><span>Saatli ziyaretlerinizin Google Takvim ile eşitlenme durumunu takip edin.</span></div>
      </header>
      <div className={styles.content}>
        {loading ? <p role="status">Takvim eşitleme durumu yükleniyor…</p> : null}
        {!loading && failed ? <p className={styles.error} role="alert">Takvim eşitleme durumu şu anda okunamıyor. Bağlantı yenilendiğinde otomatik olarak tekrar kontrol edilecek.</p> : null}
        {!loading && !failed && description ? <div className={value?.status === "synced" ? styles.synced : styles.status} role="status"><strong>{description.title}</strong><p>{description.help}</p></div> : null}
        {value && value.status !== "disabled" && value.status !== "setup_required" ? <dl className={styles.lastSync}><dt>Son başarılı eşitleme</dt><dd>{value.lastSyncedAtUtc ? <><time dateTime={value.lastSyncedAtUtc}>{formattedTime(value.lastSyncedAtUtc)}</time><small>İstanbul saati</small></> : "Henüz başarılı eşitleme yok."}</dd></dl> : null}
        {canSync ? <div className={styles.actions}>
          <button className={styles.syncButton} type="button" onClick={() => void requestSync()} disabled={submitting || cooldownSeconds > 0}>
            {submitting ? "İstek gönderiliyor…" : "Şimdi eşitle"}
          </button>
          <p className={styles.hint}>{cooldownSeconds > 0 ? `Yeniden denemek için ${cooldownSeconds} saniye bekleyin.` : "Güncel programınızı takvim sırasının önüne alın. Sonuç otomatik yenilenir."}</p>
        </div> : null}
        {manualError ? <p className={styles.error} role="alert">Eşitleme isteği gönderilemedi. Biraz sonra yeniden deneyin.</p> : null}
        {manualDone ? <p role="status">İstediğiniz eşitleme tamamlandı.</p> : manualRequestedAt ? <p role="status">Eşitleme isteği alındı. Güncel programınız öncelikle aktarılacak; sonuç otomatik yenilenir.</p> : null}
        <p className={styles.hint}>Ziyaretleri Portal Pusula’dan düzenleyin. Bağlantı hazırken ekleme, değişiklik ve iptaller birkaç dakika içinde Google Takvim’e yansır.</p>
        {value && value.status !== "disabled" && value.status !== "setup_required" ? <p className={styles.hint}>Eşitleme aksarsa bildirimleri açık telefonunuza otomatik uyarı gönderilir. Aynı sorun için uyarı tekrarlanmaz; eşitleme düzeldiğinde de haber verilir.</p> : null}
      </div>
    </section>
  );
}

export function GoogleCalendarSettings() {
  const workspace = useWorkspace();
  return workspace.code === PRIMARY_WORKSPACE_CODE ? <PrimaryCalendarSettings /> : null;
}
