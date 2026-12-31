"use client";

import { useEffect, useRef, useState } from "react";

import { useWorkspace } from "@/components/portal/workspace-context";
import { redirectToPortalLogin } from "@/platform/navigation/portal-return-path";

import styles from "./push-notification-settings.module.css";

type PushSettings = Readonly<{
  enabled: boolean;
  publicKey: string | null;
  device: Readonly<{
    id: string;
    label: string;
    lastAcceptedAtUtc: string | null;
    lastErrorCode: string | null;
  }> | null;
}>;

type BrowserState = "checking" | "supported" | "unsupported";
type Action = "enabling" | "disabling" | "testing" | null;

class PushRequestError extends Error {
  constructor(readonly status: number) {
    super("Push settings request failed.");
  }
}

function readSettings(value: unknown): PushSettings {
  if (!value || typeof value !== "object") throw new PushRequestError(500);
  const data = value as Partial<PushSettings>;
  if (
    typeof data.enabled !== "boolean" ||
    !(data.publicKey === null || typeof data.publicKey === "string") ||
    !(
      data.device === null ||
      (data.device &&
        typeof data.device.id === "string" &&
        typeof data.device.label === "string" &&
        (data.device.lastAcceptedAtUtc === null || typeof data.device.lastAcceptedAtUtc === "string") &&
        (data.device.lastErrorCode === null || typeof data.device.lastErrorCode === "string"))
    )
  ) {
    throw new PushRequestError(500);
  }
  return data as PushSettings;
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = window.setTimeout(abort, 12_000);
  init?.signal?.addEventListener("abort", abort, { once: true });
  if (init?.signal?.aborted) controller.abort();
  try {
    const response = await fetch(path, {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    });
    if (response.status === 401) redirectToPortalLogin();
    if (!response.ok) throw new PushRequestError(response.status);
    return await response.json();
  } finally {
    window.clearTimeout(timer);
    init?.signal?.removeEventListener("abort", abort);
  }
}

function isPortalWorker(registration?: ServiceWorkerRegistration): registration is ServiceWorkerRegistration {
  if (!registration?.active) return false;
  const script = new URL(registration.active.scriptURL, window.location.href);
  return script.origin === window.location.origin && script.pathname === "/sw.js";
}

async function currentRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (isPortalWorker(existing)) return existing;
  let timeout: number | undefined;
  try {
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((resolve) => { timeout = window.setTimeout(resolve, 4_000); }),
    ]);
    if (isPortalWorker(ready)) return ready;
    throw new Error("service_worker_unavailable");
  } finally {
    window.clearTimeout(timeout);
  }
}

function applicationServerKey(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(window.atob(padded), (character) => character.charCodeAt(0));
}

function usesCurrentKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const existing = subscription.options?.applicationServerKey;
  if (!existing) return false;
  const existingBytes = new Uint8Array(existing);
  return existingBytes.length === key.length && existingBytes.every((byte, index) => byte === key[index]);
}

function actionError(error: unknown): string {
  if (error instanceof PushRequestError) {
    if (error.status === 403) return "Telefon bildirimlerini değiştirme yetkiniz yok.";
    if (error.status === 429) return "Çok sık deneme yapıldı. Bir dakika sonra tekrar deneyin.";
    if (error.status === 409) return "Cihaz kaydı veya bildirim ayarı değişti. Durumu yenileyip tekrar deneyin.";
    return "Bildirim işlemi tamamlanamadı. Bağlantınızı kontrol edip tekrar deneyin.";
  }
  return "Telefon bildirimleri henüz hazır değil. Sayfayı yenileyip tekrar deneyin.";
}

function DevicePushSettings({ workspaceName }: Readonly<{ workspaceName: string }>) {
  const [browser, setBrowser] = useState<BrowserState>("checking");
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [settings, setSettings] = useState<PushSettings | null>(null);
  const [browserSubscribed, setBrowserSubscribed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<Action>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    async function load() {
      const supported = "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
      setBrowser(supported ? "supported" : "unsupported");
      if (!supported) { setLoading(false); return; }
      setPermission(Notification.permission);
      try {
        const next = readSettings(await request("/api/settings/push", { signal: controller.signal }));
        const registration = await navigator.serviceWorker.getRegistration("/");
        const subscription = isPortalWorker(registration) ? await registration.pushManager.getSubscription() : null;
        if (controller.signal.aborted) return;
        setSettings(next);
        setBrowserSubscribed(Boolean(subscription && next.publicKey && usesCurrentKey(subscription, applicationServerKey(next.publicKey))));
        setError("");
      } catch (failure) {
        if (controller.signal.aborted) return;
        setSettings(null);
        setError(failure instanceof PushRequestError && failure.status === 403
          ? "Telefon bildirimlerini görüntüleme yetkiniz yok."
          : "Telefon bildirimi durumuna şu anda ulaşılamıyor.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => { mounted.current = false; controller.abort(); };
  }, [reloadKey]);

  function refresh() {
    setLoading(true);
    setSettings(null);
    setError("");
    setMessage("");
    setReloadKey((value) => value + 1);
  }

  async function enable() {
    if (!settings?.enabled || !settings.publicKey || browser !== "supported") return;
    setAction("enabling"); setError(""); setMessage("");
    try {
      const nextPermission = Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
      if (!mounted.current) return;
      setPermission(nextPermission);
      if (nextPermission !== "granted") return;
      const registration = await currentRegistration();
      if (!mounted.current) return;
      const key = applicationServerKey(settings.publicKey);
      let subscription = await registration.pushManager.getSubscription();
      if (!mounted.current) return;
      if (subscription && (settings.device === null || !usesCurrentKey(subscription, key) || settings.device.lastErrorCode)) {
        await request("/api/settings/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}" });
        if (!mounted.current) return;
        setSettings((current) => current ? { ...current, device: null } : current);
        await subscription.unsubscribe();
        if (!mounted.current) return;
        setBrowserSubscribed(false);
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      if (!mounted.current) return;
      const next = readSettings(await request("/api/settings/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), deviceLabel: /Android/iu.test(navigator.userAgent) ? "Android telefon" : "Bu tarayıcı" }),
      }));
      if (!mounted.current) return;
      setSettings(next);
      setBrowserSubscribed(true);
      setMessage("Bu cihaz bağlandı. Deneme bildirimiyle telefonunuzdan kontrol edebilirsiniz.");
    } catch (failure) {
      if (mounted.current) setError(actionError(failure));
    } finally {
      if (mounted.current) setAction(null);
    }
  }

  async function disable() {
    setAction("disabling"); setError(""); setMessage("");
    try {
      await request("/api/settings/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!mounted.current) return;
      setSettings((current) => current ? { ...current, device: null } : current);
      setMessage("Bu cihaz için telefon bildirimleri kapatıldı.");
      try {
        const registration = await navigator.serviceWorker.getRegistration("/");
        const subscription = isPortalWorker(registration) ? await registration.pushManager.getSubscription() : null;
        await subscription?.unsubscribe();
        if (mounted.current) setBrowserSubscribed(false);
      } catch {
        if (mounted.current) setMessage("Bu işletme için bildirimler kapatıldı. Tarayıcı kaydı temizlenemedi; durumu yenileyebilirsiniz.");
      }
    } catch (failure) {
      if (mounted.current) setError(actionError(failure));
    } finally {
      if (mounted.current) setAction(null);
    }
  }

  async function test() {
    setAction("testing"); setError(""); setMessage("");
    try {
      const result = await request("/api/settings/push/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!result || typeof result !== "object" || !("status" in result) || result.status !== "accepted") throw new PushRequestError(500);
      if (mounted.current) setMessage("Deneme bildirimi için gönderim isteği alındı. Telefonunuzda göründüğünü kontrol edin.");
    } catch (failure) {
      if (mounted.current) setError(actionError(failure));
    } finally {
      if (mounted.current) setAction(null);
    }
  }

  const active = Boolean(settings?.device && !settings.device.lastErrorCode && browserSubscribed && permission === "granted");
  const configured = Boolean(settings?.enabled && settings.publicKey);
  const blocked = Boolean(action) || loading;
  let status = "Bu cihaz henüz bağlı değil.";
  let help = `${workspaceName} için telefon bildirimlerini bu cihazda açabilirsiniz.`;
  if (browser === "unsupported") {
    status = "Bu tarayıcı telefon bildirimlerini desteklemiyor.";
    help = "Bildirim destekleyen bir tarayıcıyla açın. iPhone ve iPad’de uygulamayı ana ekrana eklemeniz gerekir.";
  } else if (settings && !configured) {
    status = "Telefon bildirimleri henüz etkinleştirilmemiş.";
    help = "Kurulum tamamlandığında bu cihazı buradan bağlayabilirsiniz.";
  } else if (permission === "denied") {
    status = "Bu site için bildirim izni kapalı.";
    help = "Tarayıcının site ayarlarından bildirim iznini açın, ardından durumu yenileyin.";
  } else if (active) {
    status = "Bu cihaz bağlı.";
    help = `Bu cihaz ${workspaceName} bildirimleri için kayıtlı. Telefonunuza ulaşmasını deneme bildirimiyle kontrol edin.`;
  } else if (settings?.device) {
    status = "Bu cihazın bağlantısı yenilenmeli.";
    help = "Tarayıcı kaydı veya bildirim izni değişmiş olabilir. Bu cihazı yeniden bağlayın.";
  }

  return (
    <section className={styles.panel} aria-labelledby="push-settings-title">
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true"><svg fill="none" viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4" /></svg></span>
        <div><p>Bildirim kanalı</p><h2 id="push-settings-title">Telefon bildirimleri</h2><span>Saatli ziyaretlerinizden 1 saat önce ve 15 dakika önce hatırlatma alın. Bildirime dokunarak ilgili kaydı açın.</span></div>
      </header>
      <div className={styles.content}>
        {loading ? <p role="status">Telefon bildirimi durumu yükleniyor…</p> : (
          <>
            {settings || browser === "unsupported" ? <div className={active ? styles.activeStatus : styles.status}><strong>{status}</strong><p>{help}</p></div> : null}
            {settings?.device?.lastErrorCode ? <p className={styles.hint}>Son gönderimde bir sorun yaşandı. Bu cihazı yeniden bağlayıp deneme bildirimiyle kontrol edin.</p> : null}
            {error ? <p className={styles.error} role="alert">{error}</p> : null}
            {message ? <p role="status">{message}</p> : null}
            <div className={styles.actions}>
              {browser === "supported" && configured && !active && permission !== "denied" ? <button className="primary-action" disabled={blocked} onClick={() => void enable()} type="button">{action === "enabling" ? "Bağlanıyor…" : settings?.device ? "Bu cihazı yeniden bağla" : "Bu cihazda bildirimleri aç"}</button> : null}
              {active && configured ? <button className="primary-action" disabled={blocked} onClick={() => void test()} type="button">{action === "testing" ? "İsteniyor…" : "Deneme bildirimi gönder"}</button> : null}
              {settings?.device ? <button className="text-action" disabled={blocked} onClick={() => void disable()} type="button">{action === "disabling" ? "Kapatılıyor…" : "Bu cihazda kapat"}</button> : null}
              {browser === "supported" ? <button className="text-action" disabled={blocked} onClick={refresh} type="button">Durumu yenile</button> : null}
            </div>
            <p className={styles.hint}>Telefonun interneti ve tarayıcı bildirim izni açık olmalıdır. Pil tasarrufu ve rahatsız etmeyin ayarları bildirimi geciktirebilir.</p>
          </>
        )}
      </div>
    </section>
  );
}

export function PushNotificationSettings() {
  const workspace = useWorkspace();
  return <DevicePushSettings key={workspace.code} workspaceName={workspace.displayName} />;
}
