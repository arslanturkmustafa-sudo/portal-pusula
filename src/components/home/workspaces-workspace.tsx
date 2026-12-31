"use client";
import { useEffect, useState, type FormEvent } from "react";
import { PortalPageHeader } from "@/components/portal/portal-page-header";
import styles from "./workspaces-workspace.module.css";

type Workspace = { code: string; displayName: string; status: string; version: number };
const errors: Record<string, string> = {
  primary_database: "Ana işletmenin veritabanı başka bir işletmeye bağlanamaz.",
  database_not_empty: "Bu veritabanında kayıt var. Yeni işletme için boş bir kurulum kullanın.",
  schema_mismatch: "Veritabanının kurulum sürümü Portal Pusula ile eşleşmiyor.",
  workspace_conflict: "İşletme kodu veya veritabanı zaten kayıtlı ya da kayıt değişti. Listeyi yenileyin.",
  workspace_capacity: "Bu kurulum için işletme sınırına ulaşıldı. Kapasite değerlendirmesi gerekiyor.",
  validation_error: "Alanları kontrol edin. Yönetici parolası en az 12 karakter olmalı.",
  forbidden: "Bu işlem yalnız ana işletmenin yöneticisine açıktır.",
};

export function WorkspacesWorkspace() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/workspaces", { cache: "no-store", signal: controller.signal })
      .then(async (response) => { if (!response.ok) throw new Error(); return response.json(); })
      .then((data) => setWorkspaces(data.workspaces))
      .catch(() => { if (!controller.signal.aborted) setError("İşletmeler yüklenemedi. Bağlantıyı ve kurulum ayarlarını kontrol edin."); });
    return () => controller.abort();
  }, [revision]);

  async function save(input: unknown, method: "POST" | "PATCH") {
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch("/api/workspaces", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      const data = await response.json();
      if (!response.ok) throw new Error(errors[data.status] ?? "İşlem tamamlanamadı. Veritabanı bağlantısını ve kurulum ayarlarını kontrol edin.");
      setMessage(method === "POST" ? "İşletme hazır. İşletme kodu, e-posta ve parolayla aynı giriş adresini kullanabilirsiniz." : "İşletmenin erişim durumu güncellendi.");
      setRevision((value) => value + 1);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "İşlem tamamlanamadı.");
      return false;
    } finally { setBusy(false); }
  }
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = Object.fromEntries(new FormData(form));
    const saved = await save(input, "POST");
    // Passwords are never retained in component state or browser storage.
    for (const name of ["databasePassword", "adminPassword"]) (form.elements.namedItem(name) as HTMLInputElement).value = "";
    if (saved) form.reset();
  }
  return <>
    <PortalPageHeader context="Yönetim" title="İşletmeler" note="Tek Portal Pusula uygulaması, her işletmeye ait ayrı kayıtlar ve ekip." />
    <div className={styles.layout}>
      <section className={styles.card} aria-labelledby="workspace-list-title">
        <h2 id="workspace-list-title">Çalışma alanları</h2>
        <p>Mühendis Kafası ana işletmenizdir. Girişte işletme kodunu boş bırakabilirsiniz.</p>
        <button type="button" disabled={busy} onClick={() => { setError(""); setRevision((value) => value + 1); }}>Listeyi yenile</button>
        <ul className={styles.list}>{workspaces.map((workspace) => <li key={workspace.code}>
          <div><strong>{workspace.displayName}</strong><span>{workspace.code} · {workspace.status === "active" ? "Aktif" : "Erişim kapalı"}</span></div>
          <button disabled={busy} type="button" onClick={() => void save({ code: workspace.code, version: workspace.version, status: workspace.status === "active" ? "disabled" : "active" }, "PATCH")}>{workspace.status === "active" ? "Erişimi kapat" : "Erişimi aç"}</button>
        </li>)}</ul>
        {!workspaces.length && <p>Henüz başka işletme eklenmedi.</p>}
        <p>Erişimi kapatmak işletmenin verilerini silmez.</p>
      </section>
      <section className={styles.card} aria-labelledby="workspace-create-title">
        <h2 id="workspace-create-title">Yeni işletme</h2>
        <p>Önce Hostinger’da ayrı bir MySQL veritabanı oluşturun ve güncel boş Portal Pusula şemasını kurun. Yeni Node.js uygulaması açmanız gerekmez.</p>
        <form onSubmit={(event) => void create(event)} className={styles.form} autoComplete="off">
          <label>İşletme adı<input name="displayName" required maxLength={191} /></label>
          <label>İşletme kodu<input name="code" required minLength={3} maxLength={40} pattern="[a-z][a-z0-9-]{2,39}" placeholder="ornek-firma" /></label>
          <small>Küçük harf, rakam ve tire kullanın. Kullanıcılar girişte bu kodu yazacak.</small>
          <fieldset disabled={busy}><legend>İşletmeye özel veritabanı</legend>
            <label>Veritabanı adı<input name="databaseName" required maxLength={64} pattern="[A-Za-z0-9_]+" /></label>
            <label>Veritabanı kullanıcısı<input name="databaseUser" required maxLength={64} pattern="[A-Za-z0-9_]+" /></label>
            <label>Veritabanı parolası<input name="databasePassword" type="password" required maxLength={1024} autoComplete="new-password" /></label>
          </fieldset>
          <fieldset disabled={busy}><legend>İlk yönetici</legend>
            <label>E-posta<input name="adminEmail" type="email" required maxLength={254} /></label>
            <label>İlk parola<input name="adminPassword" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
          </fieldset>
          <button disabled={busy} type="submit">{busy ? "Kaydediliyor…" : "İşletmeyi oluştur"}</button>
        </form>
      </section>
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    {message && <p className={styles.success} role="status">{message}</p>}
  </>;
}
