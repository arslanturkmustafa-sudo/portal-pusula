export default function Loading() {
  return (
    <main role="status" style={{ minHeight: "60vh", display: "grid", placeContent: "center", gap: 16, padding: 32, color: "#102c2a", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ margin: 0 }}>Portal Pusula açılıyor…</h1>
      <p style={{ margin: 0 }}>Bağlantı yavaşsa yükleme biraz sürebilir.</p>
      <a href="" style={{ color: "inherit" }}>Uzun sürüyorsa yeniden dene</a>
    </main>
  );
}
