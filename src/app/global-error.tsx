"use client";

export default function GlobalError() {
  return (
    <html lang="tr">
      <body style={{ margin: 0, background: "#f3efe6", color: "#102c2a", fontFamily: "system-ui, sans-serif" }}>
        <main style={{ minHeight: "100vh", display: "grid", placeContent: "center", gap: 20, padding: 32, boxSizing: "border-box" }}>
          <h1 style={{ margin: 0 }}>Sayfa açılamadı.</h1>
          <p style={{ margin: 0, maxWidth: 520, lineHeight: 1.7 }}>Bağlantınızı kontrol edip sayfayı yeniden açın. Sorun sürerse tarayıcı üzerinden tekrar deneyin.</p>
          <a href="" style={{ color: "inherit", fontWeight: 700 }}>Sayfayı yeniden aç</a>
        </main>
      </body>
    </html>
  );
}
