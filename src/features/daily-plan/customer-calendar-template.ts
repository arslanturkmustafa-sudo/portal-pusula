/** Shared customer-facing print layout. Only explicitly shareable fields enter here. */
type CalendarVisit = Readonly<{
  date: string;
  location: string | null;
  status: string;
  id: string;
}>;

type CustomerCalendar = Readonly<{
  customerName: string;
  range: Readonly<{ startDate: string; endDate: string }>;
  view: "day" | "week" | "month";
  visits: readonly CalendarVisit[];
}>;

const WEEKDAYS = ["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"];
const MONTHS = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
const DAY_MS = 86_400_000;

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function utcDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function monthLabel(value: string): string {
  const [year, month] = value.split("-").map(Number);
  return `${MONTHS[month - 1]} ${year}`;
}

function displayDate(value: string): string {
  return value.split("-").reverse().join(".");
}

function locationName(visit: CalendarVisit): string {
  return visit.location?.trim() ? visit.location : "Müşteri ziyareti";
}

function isOnline(location: string): boolean {
  return /online|çevrim\s*içi|çevrimiçi/iu.test(location);
}

function renderGrid(input: CustomerCalendar, visits: readonly CalendarVisit[], tone: (location: string) => string): string {
  const start = utcDate(input.range.startDate);
  const end = utcDate(input.range.endDate);
  const offset = (start.getUTCDay() + 6) % 7;
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
  const cells = Math.ceil((offset + days) / 7) * 7;
  const dayCells = Array.from({ length: cells }, (_, index) => {
    const dayOffset = index - offset;
    if (dayOffset < 0 || dayOffset >= days) return '<div class="day blank" aria-hidden="true"></div>';
    const current = new Date(start.getTime() + dayOffset * DAY_MS);
    const isoDate = current.toISOString().slice(0, 10);
    const daily = visits.filter((visit) => visit.date === isoDate);
    const labels = [...new Set(daily.map(locationName))];
    const color = labels.length ? tone(labels[0]) : "";
    const multiMonth = input.range.startDate.slice(0, 7) !== input.range.endDate.slice(0, 7);
    const dayNumber = String(current.getUTCDate()).padStart(2, "0");
    const dayTitle = multiMonth ? `${dayNumber} ${MONTHS[current.getUTCMonth()]}` : dayNumber;
    const extra = daily.length > 1 ? `<span class="daily-count">${daily.length} ziyaret</span>` : "";
    const label = labels.length ? `<span class="day-location">${escapeHtml(labels[0])}</span>${extra}` : "";
    const fullLabel = `${displayDate(isoDate)}${labels.length ? `: ${labels.join(", ")}` : ""}`;
    return `<div class="day ${index % 7 >= 5 ? "weekend" : ""} ${daily.length ? `has-visit ${color}` : ""}" data-date="${isoDate}" aria-label="${escapeHtml(fullLabel)}"><span class="day-number">${dayTitle}</span>${label}</div>`;
  }).join("");
  return `<div class="weekdays">${WEEKDAYS.map((day) => `<span>${day}</span>`).join("")}</div><div class="month-grid ${cells > 35 ? "six-weeks" : ""}">${dayCells}</div>`;
}

function renderVisit(visit: CalendarVisit, tone: string): string {
  const date = utcDate(visit.date);
  const weekday = WEEKDAYS[(date.getUTCDay() + 6) % 7];
  const makeup = visit.status === "Telafi ziyareti" ? '<span class="makeup">Telafi ziyareti</span>' : "";
  return `<li class="visit" data-visit-id="${escapeHtml(visit.id)}"><div class="date-badge ${tone}"><b>${visit.date.slice(-2)}</b><span>${MONTHS[date.getUTCMonth()].toLocaleUpperCase("tr-TR")}</span></div><div class="visit-info"><h3>${escapeHtml(locationName(visit))}</h3><p><span>${weekday}</span> · <time datetime="${escapeHtml(visit.date)}">${displayDate(visit.date)}</time></p>${makeup}</div></li>`;
}

const STYLES = `
*{box-sizing:border-box}html{font-family:"Segoe UI",Arial,sans-serif;color:#203849;background:#e8edee}body{margin:0;padding:24px}
.sheet{width:297mm;min-height:210mm;margin:0 auto 24px;padding:12mm 12mm 7mm;background:#f7f9f8;box-shadow:0 4px 28px #142d3d1a}
.hero{margin:-12mm -12mm 0;padding:10mm 12mm 9mm;background:#142d3d;color:white;display:flex;justify-content:space-between;gap:10mm;align-items:center}
.identity{min-width:0;flex:1}.eyebrow{margin:0 0 5mm;border-left:4px solid #5bc4b3;padding-left:12px;color:#c9dfe2;font-size:12px;font-weight:700;letter-spacing:.08em}
h1{margin:0;font-size:40px;line-height:1.12;overflow-wrap:anywhere}.long-name h1{font-size:26px}.long-name .hero{padding-top:8mm;padding-bottom:7mm}.very-long-name h1{font-size:22px}.range{margin:5mm 0 0;font-size:13px;color:#c9d8df}
.hero-meta{flex:0 0 68mm;border-left:1px solid #466171;padding-left:8mm;text-align:right}.period{margin:0;font-size:32px;font-weight:300;line-height:1.15}.visit-count{display:inline-block;margin:5mm 0 0;padding:9px 17px;border-radius:24px;background:#274657;font-size:11px;font-weight:700;letter-spacing:.04em}.visit-count:before{content:"";display:inline-block;width:8px;height:8px;margin-right:10px;border-radius:50%;background:#5bc4b3}
.content{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(0,1fr);gap:12mm;margin-top:8mm}h2{margin:0;font-size:19px;line-height:1.3}.subheading{margin:2mm 0 6mm;color:#697d86;font-size:11px;line-height:1.4}
.weekdays,.month-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:1mm}.weekdays{margin-bottom:3mm;color:#697d86;font-size:10px;font-weight:600;text-align:center}
.day{height:17mm;padding:2.2mm 2.7mm;border-radius:2mm;background:#fff;min-width:0;position:relative}.day.weekend{background:#f0f3f3;color:#8799a0}.day.blank{background:transparent}.day-number{display:block;color:#697d86;font-size:16px;line-height:1.15}.has-visit .day-number{font-size:20px;font-weight:700;color:inherit}.has-visit:before{content:"";position:absolute;left:0;top:2.5mm;bottom:2.5mm;width:3px;border-radius:2px;background:currentColor}
.day-location{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:10px;line-height:1.2;margin-top:2mm;overflow-wrap:anywhere}.daily-count{display:block;font-size:9px;font-weight:700;margin-top:1px}.day:has(.daily-count) .day-location{-webkit-line-clamp:1}.six-weeks .day{height:15mm;padding-top:1.7mm}.six-weeks .day-number{font-size:16px}.six-weeks .day-location{margin-top:1mm;font-size:9px}
.very-long-name .day{height:15mm}.very-long-name .six-weeks .day{height:14mm}
.tone-0{color:#087f78!important;background:#e7f4f0!important}.tone-1{color:#785d9b!important;background:#f0eaf8!important}.tone-2{color:#376695!important;background:#edf2fa!important}.tone-3{color:#9a5267!important;background:#faedf1!important}.tone-online{color:#a46517!important;background:#fbf0dd!important}
.legend{display:flex;flex-wrap:wrap;gap:3mm 7mm;margin-top:5mm;font-size:10px;color:#697d86}.legend-item{display:flex;align-items:baseline;gap:6px;min-width:0;max-width:45%;overflow-wrap:anywhere}.legend-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.legend-dot{width:8px;height:8px;border-radius:50%;background:currentColor!important;flex:none}
.agenda{margin:0;padding:0;list-style:none}.visit{display:flex;gap:4mm;align-items:flex-start;min-height:17mm;padding:0 0 2mm;margin-bottom:1mm;break-inside:avoid}.date-badge{width:15mm;min-height:14mm;padding:1mm;border-radius:2mm;text-align:center;flex:none}.date-badge b{display:block;font-size:24px;line-height:1.1}.date-badge span{display:block;margin-top:1mm;font-size:8px;font-weight:700}.visit-info{min-width:0;flex:1;padding:1mm 0 3mm;border-bottom:1px solid #dfe6e7}.visit:last-child .visit-info{border:0}.visit h3{margin:0;font-size:15px;line-height:1.2;overflow-wrap:anywhere}.visit p{margin:2mm 0 0;font-size:10px;color:#697d86;line-height:1.3}.makeup{display:block;margin-top:1mm;color:#a46517;font-size:10px;font-weight:600}.empty{color:#697d86;font-size:13px;line-height:1.6}.continued{font-size:11px;color:#697d86;margin:3mm 0 0}
footer{display:flex;justify-content:space-between;gap:8mm;margin-top:7mm;padding-top:4mm;border-top:1px solid #dfe6e7;font-size:10px;color:#697d86}footer strong{font-size:10px;letter-spacing:.04em}footer .footer-customer{max-width:55%;text-align:right;overflow-wrap:anywhere}.notice{max-width:297mm;margin:0 auto;color:#526872;font-size:12px;line-height:1.5}
.details h2{margin-top:8mm}.detail-table{margin-top:5mm;width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px}.detail-table th{text-align:left;font-size:10px;text-transform:uppercase;color:#697d86;padding:3mm;border-bottom:2px solid #dfe6e7}.detail-table td{padding:3mm;border-bottom:1px solid #dfe6e7;vertical-align:top;overflow-wrap:anywhere}.detail-table tr{break-inside:avoid}.detail-table th:first-child{width:25%}.detail-table th:last-child{width:25%}.detail-table time{font-weight:600}.detail-table small{display:block;margin-top:1mm;color:#697d86}.view-day .day,.view-week .day{height:24mm}.has-details .visit h3{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.seven-visits .visit{min-height:14mm;margin-bottom:0;padding-bottom:1mm}.seven-visits .date-badge{min-height:12mm;width:14mm}.seven-visits .date-badge b{font-size:22px}.seven-visits .visit-info{padding:.5mm 0 2mm}.seven-visits .visit p{margin-top:1.5mm}
@media screen and (max-width:900px){body{padding:12px}.sheet{width:100%;min-height:0;padding:20px}.hero{margin:-20px -20px 0;padding:24px 20px;gap:20px}h1{font-size:30px}.hero-meta{flex-basis:32%;padding-left:16px}.period{font-size:22px}.visit-count{font-size:9px;padding:8px}.content{grid-template-columns:1fr;gap:24px}.day,.six-weeks .day{height:72px;padding:8px}.weekdays{font-size:9px}.day-number{font-size:16px}.legend{gap:12px}.notice{padding:0 8px}}
@media print{html,body{background:#f7f9f8;margin:0;padding:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}.sheet{width:297mm;min-height:209mm;margin:0;box-shadow:none;break-after:page}.sheet:last-of-type{break-after:auto}.notice{display:none}.hero,.calendar,footer{break-inside:avoid}@page{size:A4 landscape;margin:0}}
`;

export function renderCustomerCalendar(input: CustomerCalendar): string {
  const visits = [...input.visits].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const locations = [...new Set(visits.map(locationName))];
  // A location keeps its color across customers, selected periods and visit ordering.
  const tone = (location: string): string => isOnline(location) ? "tone-online" : `tone-${[...location.trim().toLocaleLowerCase("tr-TR")].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 4}`;
  const period = input.range.startDate.slice(0, 7) === input.range.endDate.slice(0, 7)
    ? monthLabel(input.range.startDate)
    : `${monthLabel(input.range.startDate)} - ${monthLabel(input.range.endDate)}`;
  const range = `${displayDate(input.range.startDate)} - ${displayDate(input.range.endDate)}`;
  const name = escapeHtml(input.customerName);
  const hasMakeup = visits.some((visit) => visit.status === "Telafi ziyareti");
  const heading = input.view === "month" ? "AYLIK ZİYARET PROGRAMI" : input.view === "week" ? "HAFTALIK ZİYARET PROGRAMI" : "GÜNLÜK ZİYARET PROGRAMI";
  const header = `<header class="hero"><div class="identity"><p class="eyebrow">${heading}</p><h1>${name}</h1><p class="range">${range}</p></div><div class="hero-meta"><p class="period">${escapeHtml(period.toLocaleUpperCase("tr-TR"))}</p><p class="visit-count">${visits.length} ${hasMakeup ? "ZİYARET" : "PLANLANAN ZİYARET"}</p></div></header>`;
  // Crowded programs get a full detail list on additional pages; no records are dropped.
  const needsDetails = visits.length > 7
    || visits.some((visit) => locationName(visit).length > 52)
    || (visits.length > 4 && (hasMakeup || input.customerName.length > 100 || visits.some((visit) => locationName(visit).length > 28)));
  const pageClass = `sheet view-${input.view}${visits.length === 7 && !needsDetails ? " seven-visits" : ""}${input.customerName.length > 34 ? " long-name" : ""}${input.customerName.length > 100 ? " very-long-name" : ""}${needsDetails ? " has-details" : ""}`;
  const preview = visits.slice(0, needsDetails ? 4 : 7);
  const chunks: CalendarVisit[][] = [];
  if (needsDetails) {
    // Leave room for wrapped customer/location names as well as repeated page furniture.
    for (let i = 0; i < visits.length; i += 5) chunks.push(visits.slice(i, i + 5));
  }
  const totalPages = chunks.length + 1;
  const footer = (page: number): string => `<footer><span><strong>PORTAL PUSULA</strong> / Müşteri takvimi</span><span class="footer-customer">${name} · ${escapeHtml(period)}${totalPages > 1 ? ` · ${page} / ${totalPages}` : ""}</span></footer>`;
  const legend = locations.slice(0, 3).map((location) => `<span class="legend-item"><i class="legend-dot ${tone(location)}" aria-hidden="true"></i><span class="legend-label">${escapeHtml(location)} · ${visits.filter((visit) => locationName(visit) === location).length} ziyaret</span></span>`).join("") + (locations.length > 3 ? `<span>+${locations.length - 3} konum</span>` : "");
  const agenda = preview.length ? `<ol class="agenda">${preview.map((visit) => renderVisit(visit, tone(locationName(visit)))).join("")}</ol>` : '<p class="empty">Seçilen dönemde plan kaydı bulunmuyor.</p>';
  const continuation = needsDetails ? '<p class="continued">Ziyaretlerin tamamı sonraki sayfalarda listelenmiştir.</p>' : "";
  const details = chunks.map((chunk, i) => `<section class="${pageClass} details">${header}<h2>Ziyaret programı · Ayrıntılı liste</h2><table class="detail-table"><thead><tr><th>Tarih</th><th>Konum</th><th>Durum</th></tr></thead><tbody>${chunk.map((visit) => `<tr data-detail-visit-id="${escapeHtml(visit.id)}"><td><time datetime="${escapeHtml(visit.date)}">${displayDate(visit.date)}</time><small>${WEEKDAYS[(utcDate(visit.date).getUTCDay() + 6) % 7]}</small></td><td>${escapeHtml(locationName(visit))}</td><td>${escapeHtml(visit.status)}</td></tr>`).join("")}</tbody></table>${footer(i + 2)}</section>`).join("");
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name} takvimi · Portal Pusula</title><style>${STYLES}</style></head><body><main><section class="${pageClass}">${header}<div class="content"><section class="calendar"><h2>${input.view === "month" ? "Aylık görünüm" : "Takvim görünümü"}</h2><p class="subheading">Ziyaret günleri renklerle işaretlenmiştir.</p>${renderGrid(input, visits, tone)}<div class="legend">${legend}</div></section><section><h2>Ziyaret programı</h2><p class="subheading">${hasMakeup ? "Planlanan ziyaretler ve telafi ziyaretleri." : "Tüm kayıtlar planlanan müşteri ziyaretidir."}</p>${agenda}${continuation}</section></div>${footer(1)}</section>${details}</main><p class="notice">PDF kaydetmek için tarayıcınızın Yazdır komutunu kullanın. A4 yatay düzenini seçin, üstbilgi ve altbilgileri kapatın. Bu müşteri çıktısı yalnız planlanan ve telafi bekleyen ziyaretleri ve paylaşılabilir konumları içerir.</p></body></html>`;
}
