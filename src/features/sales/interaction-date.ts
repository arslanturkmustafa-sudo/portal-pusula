import type { SalesInteraction } from "./model";

const dateTime = (value: string) => new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

// A day-only value does not imply a clock time. Accept old import references
// while exposing only the calendar day in the current read model.
export function importedInteractionDay(interaction: SalesInteraction): string | null {
  const match = /^(?:@calendar-day:|Excel: OptiPusula_Musteri_Takibi\.xlsx \| ID: \d+ \| Tarih \(gün\): )(\d{4}-\d{2}-\d{2})(?:$| \|)/u.exec(interaction.documentRef);
  if (!match) return null;
  const parsed = new Date(`${match[1]}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

const calendarDay = (value: string) => new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "medium" }).format(new Date(`${value}T12:00:00Z`));

export function salesInteractionDate(interaction: SalesInteraction): string {
  if (interaction.occurredAtUtc) return dateTime(interaction.occurredAtUtc);
  const day = importedInteractionDay(interaction);
  return day ? calendarDay(day) : "Tarih bilinmiyor";
}

export function salesLastContactDate(customerId: string, lastContactAtUtc: string | null, interactions: SalesInteraction[]): string {
  const day = interactions.filter((item) => item.customerId === customerId && item.direction !== "note" && !["not_sent", "address_missing"].includes(item.status))
    .map(importedInteractionDay).filter((value): value is string => value !== null).sort().at(-1);
  const actualDay = lastContactAtUtc ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(lastContactAtUtc)) : null;
  if (day && (!actualDay || day > actualDay)) return calendarDay(day);
  return lastContactAtUtc ? dateTime(lastContactAtUtc) : "Bilinen tarih yok";
}
